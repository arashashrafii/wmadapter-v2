# Media support (WM-06)

| Feature | v2 with live browser | Python gateway |
| --- | --- | --- |
| Image generation | 501 `image_generation_not_supported` | Qwen Create Image flow, behind `image_generation_verified*` |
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
`tests/test_qwen_media_boundary.py`, `tests/test_qwen_images.py`), by reading
them, not by replaying them:

- **Missing:** the live Qwen image flow, its per-model verification flags and
  its artifact validation. The `qwen.image_generation_verified*` config keys do
  not enable anything in the v2 gateway.
- **Missing:** request validation for editing and video before the 501, and
  rejection of `size`/`aspect_ratio` on models other than `qwen-image-3.0`.
- **Open:** models labelled `vision` are still listed, but the gateway rejects
  image input with HTTP 400.
