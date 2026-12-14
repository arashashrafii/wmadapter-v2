import { HttpError } from "../../validation";

/** 501 for a media feature no available driver can perform. */
export function mediaNotSupported(
  code: "image_generation_not_supported" | "image_editing_not_supported" | "video_generation_not_supported",
): HttpError {
  const feature = code.replace("_not_supported", "").replace("_", " ");
  const error = new HttpError(501, `Live ${feature} is not available on this gateway`);
  error.code = code;
  return error;
}
