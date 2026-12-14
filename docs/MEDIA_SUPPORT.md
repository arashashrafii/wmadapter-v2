# Media support (WM-06)

| Feature | v2 with live browser | Python gateway |
| --- | --- | --- |
| Image generation | 501 `image_generation_not_supported` | Qwen Create Image flow, behind `image_generation_verified*` (unverified Qwen models: 501 `image_generation_unverified`; non-Qwen: 501 `image_generation_not_supported`) |
| Image editing | 501 `image_editing_not_supported` | 501 `image_editing_not_supported` |
| Video generation and status | 501 `video_generation_not_supported` | 501 `video_generation_not_supported` |

- Web image models and `auto/image_gen` are not listed by `/v1/models` while
  generation is unavailable; chat requests for them return 501.
- Placeholder images exist only for simulated tests
  (`WMADAPTER_SIMULATE_MEDIA=true` and no Chrome).
- Image input is separate from generation and is unchanged here.

## Remaining parity gaps

Compared with `arashashrafii/wmadapter` `447d7e3`
(`docs/QWEN_IMAGE_CONTRACT.md`, `tests/fixtures/qwen_multimodal_workflows.json`,
`tests/test_qwen_media_boundary.py`, `tests/test_qwen_images.py`,
`tests/test_qwen_image_contract.py`,
`src/wmadapter/providers/qwen/image_contract.py`,
`src/wmadapter/providers/qwen/images.py`; handler claims additionally checked
against `src/wmadapter/main.py`, `src/wmadapter/service.py` and
`src/wmadapter/providers/qwen/chat.py`), by reading them, not by replaying
them. Note `qwen_multimodal_workflows.json` pins negative evidence only: for
`qwen-chat`, `image_understanding`, `image_editing` and video understanding
are all unverified/false; only text and image generation are verified.

- **Missing:** the live Qwen image flow (Create Image mode, explicit
  Qwen-Image 3.0 selection, artifact snapshot-before-submit), its per-model
  verification flags and its two-stage artifact validation (provider HTTPS
  host allowlist, 20 MB cap, magic-bytes ≡ MIME, re-validated at the HTTP
  boundary). The `qwen.image_generation_verified*` config keys do not enable
  anything in the v2 gateway or the legacy stub provider.
- **Missing:** ratio normalization parity — pixel sizes snap to the nearest
  preset within 1% (16 384px cap, presetless shapes rejected,
  `auto`/`automatic` leave the UI default). In v2, size normalization still
  runs for `qwen-image-3.0` before the 501, but `size`/`aspect_ratio` are not
  rejected on other models, and editing/video requests are not validated
  before their 501 (Python returns 400 `unsupported_feature` for unknown
  fields and 404 for unknown models first).
- **Different contract:** Python lists `qwen-image-3.0` with
  `capabilities.image_generation=false` until verified (and exposes the same
  per-model view at `GET /props?model=`); v2 hides unavailable image models
  from `/v1/models` instead.
- **Open:** models labelled `vision` are still listed, but the gateway rejects
  image input with HTTP 400. Python lists them too, but with an explicit
  `image_input=false` capability; v2 has no per-model capability field in
  `/v1/models` yet, so the listing can be misread as support.
