# 모델 조합별 번역 품질 비교 (예시 화면 dbg/samples/*.png). 결과: dbg/eval/*.json, 바뀐 줄은 * 표시
# 사용: PowerShell 에서  .\server\compare_all.ps1
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)
$py = "server\.venv\Scripts\python.exe"
$env:PYTHONIOENCODING = "utf-8"
Remove-Item Env:EVAL_LLM, Env:EVAL_VLM, Env:VLM_MODEL -ErrorAction SilentlyContinue

Write-Host "`n===== 1) 기존 OCR + PLaMo =====" -ForegroundColor Cyan
& $py -I server\eval.py plamo baseline --llm | Tee-Object dbg\eval\plamo.txt

Write-Host "`n===== 2) PaddleOCR-VL(만화) + PLaMo =====" -ForegroundColor Cyan
& $py -I server\eval.py vlm_paddle plamo --llm --vlm | Tee-Object dbg\eval\vlm_paddle.txt

Write-Host "`n===== 3) Qwen3-VL 8B + PLaMo =====" -ForegroundColor Cyan
& $py -I server\eval.py vlm_qwen plamo --llm --qwen | Tee-Object dbg\eval\vlm_qwen.txt

Remove-Item Env:EVAL_LLM, Env:EVAL_VLM, Env:VLM_MODEL -ErrorAction SilentlyContinue
Write-Host "`n끝. 결과: dbg\eval\plamo.txt, vlm_paddle.txt, vlm_qwen.txt" -ForegroundColor Green
