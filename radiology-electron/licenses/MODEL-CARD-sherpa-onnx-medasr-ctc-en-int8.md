---
license: other
license_name: health-ai-developer-foundations
license_link: https://developers.google.com/health-ai-developer-foundations/terms
language:
- en
pipeline_tag: automatic-speech-recognition
library_name: sherpa-onnx
tags:
- medical-asr
- radiology
- medical
- onnx
- sherpa-onnx
---

# Introduction

This directory includes models sourced from:

https://github.com/Google-Health/medasr

The files shipped with OMSAT-C (`model.int8.onnx`, `tokens.txt`) are
converted and quantized derivatives of that model, not Google's original
weights: the sherpa-onnx maintainer converted MedASR to ONNX and quantized it
to INT8. They are redistributed unchanged from:

https://huggingface.co/csukuangfj/sherpa-onnx-medasr-ctc-en-int8-2025-12-25
(pinned revision `780221e413159bd82fcbd728632213cdf1b2bc81`)

All model files are governed by the Health AI Developer Foundations Terms of Use.
For full licensing details, please refer to:

https://developers.google.com/health-ai-developer-foundations/terms
