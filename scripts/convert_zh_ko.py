"""중국어->한국어 직접 모델(shun89/opus-mt-zh-ko, Apache-2.0)을 브라우저용 int8 ONNX 로 변환해 models-direct/zh-ko/ 에 둔다.

준비:  pip install torch transformers sentencepiece "optimum[onnxruntime]" onnx onnxscript
사용:  python scripts/convert_zh_ko.py
  1) HF 에서 원본(pytorch_model.bin 310MB)을 받는다 (임시 폴더)
  2) optimum 으로 ONNX 내보내기 -> onnxruntime 동적 양자화(int8, MatMul+Gather)
  3) SentencePiece(BPE) 점수표 src_scores.json 추출 (JS 쪽 토크나이저가 사용), vocab.json 복사
토크나이저는 direct-worker.mjs 에 직접 구현되어 있고, 변환 결과와 Marian 토크나이저의 ID 가 같은 것을 확인했다.
"""
import json
import os
import subprocess
import sys
import tempfile
import urllib.request

REPO = "https://huggingface.co/shun89/opus-mt-zh-ko/resolve/main/"
FILES = ["config.json", "generation_config.json", "pytorch_model.bin", "source.spm", "target.spm", "vocab.json", "special_tokens_map.json", "tokenizer_config.json"]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "models-direct", "zh-ko")


def main():
    from onnxruntime.quantization import QuantType, quantize_dynamic
    from sentencepiece import sentencepiece_model_pb2 as pb

    os.makedirs(OUT, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        src = os.path.join(tmp, "src")
        onnx = os.path.join(tmp, "onnx")
        os.makedirs(src)
        for f in FILES:
            print("다운로드", f, flush=True)
            urllib.request.urlretrieve(REPO + f, os.path.join(src, f))
        subprocess.check_call([sys.executable, "-m", "optimum.exporters.onnx", "-m", src, "--task", "text2text-generation", onnx])
        for name, dst in (("encoder_model", "encoder.onnx"), ("decoder_model", "decoder.onnx")):
            quantize_dynamic(os.path.join(onnx, name + ".onnx"), os.path.join(OUT, dst), weight_type=QuantType.QInt8, op_types_to_quantize=["MatMul", "Gather"])
        m = pb.ModelProto()
        m.ParseFromString(open(os.path.join(src, "source.spm"), "rb").read())
        scores = {p.piece: p.score for p in m.pieces if p.type in (1, 4)}  # 일반/사용자 정의 조각
        json.dump(scores, open(os.path.join(OUT, "src_scores.json"), "w", encoding="utf-8"), ensure_ascii=False)
        open(os.path.join(OUT, "vocab.json"), "wb").write(open(os.path.join(src, "vocab.json"), "rb").read())
    print("완료:", OUT)


if __name__ == "__main__":
    main()
