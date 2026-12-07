"""일본어->한국어 디코더를 '교차 주의 K/V 한 번만 계산' 구조로 다시 내보낸다 (원본 sappho 모델의 fp32 가중치 사용).

원본 ONNX 디코더는 글자 하나를 만들 때마다 인코더 출력에서 교차 주의의 K/V 를 매번 다시 계산한다.
여기서는 그것을 cross.onnx 로 한 번만 계산해 두고, 한 글자씩 도는 step.onnx 는 그 값을 입력으로 받는다. (PC 에서 번역 약 45% 빨라짐)
출력: models-direct/ja-ko/cross.onnx, step.onnx (int8 동적 양자화). 인코더(encoder.onnx)는 fetch_direct.py 가 받은 것을 그대로 쓴다.

필요: pip install torch safetensors onnx onnxruntime   (사용:  python -I scripts/convert_ja_cache.py [model.safetensors 경로])
가중치는 sappho192/aihub-ja-ko-translator (디코더 KoGPT2 는 CC-BY-NC-SA 4.0, AI Hub 데이터는 국외 이용 시 별도 합의 필요 -> 개인·국내 사용 전제)
"""
import hashlib
import json
import math
import os
import sys
import tempfile
import urllib.request

import torch
import torch.nn as nn
from onnxruntime.quantization import QuantType, quantize_dynamic
from safetensors.torch import load_file

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
OUT = os.path.join(ROOT, "models-direct", "ja-ko")
REPO = "sappho192/aihub-ja-ko-translator"
L, H, D, NH = 12, 768, 64, 12


def fetch_weights():
    meta = json.loads(urllib.request.urlopen(f"https://huggingface.co/api/models/{REPO}?blobs=true").read())
    want = {x["rfilename"]: (x.get("lfs") or {}).get("sha256") for x in meta["siblings"]}["model.safetensors"]
    path = os.path.join(tempfile.gettempdir(), "sappho-model.safetensors")
    if not (os.path.exists(path) and hashlib.sha256(open(path, "rb").read()).hexdigest() == want):
        print("다운로드 model.safetensors (약 1GB)", flush=True)
        urllib.request.urlretrieve(f"https://huggingface.co/{REPO}/resolve/main/model.safetensors", path)
        if hashlib.sha256(open(path, "rb").read()).hexdigest() != want:
            raise SystemExit("해시 불일치: model.safetensors")
    return path


def main():
    W = load_file(sys.argv[1] if len(sys.argv) > 1 else fetch_weights())
    g = lambda k: W["decoder.transformer." + k].float()
    P = lambda t: nn.Parameter(t, requires_grad=False)
    ln = lambda x, w, b: torch.nn.functional.layer_norm(x, (H,), w, b, 1e-5)
    gelu = lambda x: 0.5 * x * (1 + torch.tanh(math.sqrt(2 / math.pi) * (x + 0.044715 * x**3)))
    heads = lambda x: x.view(x.shape[0], x.shape[1], NH, D).permute(0, 2, 1, 3)

    class Cross(nn.Module):  # 인코더 출력 -> 층마다 교차 주의 K, V (한 번만)
        def __init__(s):
            super().__init__()
            s.w = nn.ParameterList([P(g(f"h.{l}.crossattention.c_attn.weight")) for l in range(L)])
            s.b = nn.ParameterList([P(g(f"h.{l}.crossattention.c_attn.bias")) for l in range(L)])

        def forward(s, enc):
            out = []
            for l in range(L):
                kv = enc @ s.w[l] + s.b[l]
                out += [heads(kv[..., :H]), heads(kv[..., H:])]
            return tuple(out)

    names = ["ln_1.weight", "ln_1.bias", "attn.c_attn.weight", "attn.c_attn.bias", "attn.c_proj.weight", "attn.c_proj.bias",
             "ln_cross_attn.weight", "ln_cross_attn.bias", "crossattention.q_attn.weight", "crossattention.q_attn.bias",
             "crossattention.c_proj.weight", "crossattention.c_proj.bias", "ln_2.weight", "ln_2.bias",
             "mlp.c_fc.weight", "mlp.c_fc.bias", "mlp.c_proj.weight", "mlp.c_proj.bias"]

    class Step(nn.Module):  # 토큰 하나 -> 다음 토큰 로짓 (자기 주의 KV 캐시 + 미리 계산한 교차 K/V)
        def __init__(s):
            super().__init__()
            s.wte, s.wpe = P(g("wte.weight")), P(g("wpe.weight"))
            s.lm = P(g("wte.weight").t().contiguous())
            s.lnf_w, s.lnf_b = P(g("ln_f.weight")), P(g("ln_f.bias"))
            s.p = nn.ModuleList()
            for l in range(L):
                m = nn.Module()
                for n in names:
                    m.register_parameter(n.replace(".", "_"), P(g(f"h.{l}.{n}")))
                s.p.append(m)

        def forward(s, input_ids, *kv):
            past, cross = kv[: 2 * L], kv[2 * L :]
            pos = past[0].shape[2]
            x = s.wte[input_ids] + s.wpe[pos : pos + 1][None]
            present = []
            for l in range(L):
                m = s.p[l]
                a = ln(x, m.ln_1_weight, m.ln_1_bias)
                qkv = a @ m.attn_c_attn_weight + m.attn_c_attn_bias
                q, k, v = heads(qkv[..., :H]), heads(qkv[..., H : 2 * H]), heads(qkv[..., 2 * H :])
                k, v = torch.cat([past[2 * l], k], 2), torch.cat([past[2 * l + 1], v], 2)
                present += [k, v]
                att = (torch.softmax(q @ k.transpose(-1, -2) / math.sqrt(D), -1) @ v).permute(0, 2, 1, 3).reshape(1, 1, H)
                x = x + att @ m.attn_c_proj_weight + m.attn_c_proj_bias
                a = ln(x, m.ln_cross_attn_weight, m.ln_cross_attn_bias)
                q = heads(a @ m.crossattention_q_attn_weight + m.crossattention_q_attn_bias)
                att = (torch.softmax(q @ cross[2 * l].transpose(-1, -2) / math.sqrt(D), -1) @ cross[2 * l + 1]).permute(0, 2, 1, 3).reshape(1, 1, H)
                x = x + att @ m.crossattention_c_proj_weight + m.crossattention_c_proj_bias
                a = ln(x, m.ln_2_weight, m.ln_2_bias)
                x = x + gelu(a @ m.mlp_c_fc_weight + m.mlp_c_fc_bias) @ m.mlp_c_proj_weight + m.mlp_c_proj_bias
            return (ln(x, s.lnf_w, s.lnf_b) @ s.lm,) + tuple(present)

    cross, step = Cross().eval(), Step().eval()
    kv = [f"{p}.{l}.{k}" for p in ("cross",) for l in range(L) for k in ("key", "value")]
    pn = [f"past_key_values.{l}.{k}" for l in range(L) for k in ("key", "value")]
    on = [f"present.{l}.{k}" for l in range(L) for k in ("key", "value")]
    os.makedirs(OUT, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        enc = torch.randn(1, 7, H)
        torch.onnx.export(cross, (enc,), f"{tmp}/cross.onnx", input_names=["encoder_hidden_states"], output_names=kv,
                          dynamic_axes={"encoder_hidden_states": {1: "E"}, **{n: {2: "E"} for n in kv}}, opset_version=17, dynamo=False)
        past = [torch.zeros(1, 12, 3, 64) for _ in range(2 * L)]
        torch.onnx.export(step, (torch.tensor([[5]]), *past, *cross(enc)), f"{tmp}/step.onnx", input_names=["input_ids"] + pn + kv,
                          output_names=["logits"] + on,
                          dynamic_axes={**{n: {2: "P"} for n in pn}, **{n: {2: "E"} for n in kv}, **{n: {2: "P1"} for n in on}}, opset_version=17, dynamo=False)
        for n in ("cross", "step"):
            quantize_dynamic(f"{tmp}/{n}.onnx", os.path.join(OUT, n + ".onnx"), weight_type=QuantType.QInt8, op_types_to_quantize=["MatMul", "Gather"])
    for n in ("cross", "step"):
        print(n, os.path.getsize(os.path.join(OUT, n + ".onnx")) // 1000000, "MB")
    print("완료:", OUT)


if __name__ == "__main__":
    main()
