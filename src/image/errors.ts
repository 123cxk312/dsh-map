export type ImageErrorCode =
  | 'IMAGE_INVALID_ARGUMENT'
  | 'IMAGE_INVALID_CHARACTERS'
  | 'IMAGE_NO_INPUT'
  | 'IMAGE_TOO_MANY_FILES'
  | 'IMAGE_UNSUPPORTED_IMAGE'
  | 'IMAGE_TOO_LARGE'
  | 'IMAGE_EMPTY_GRID'
  | 'IMAGE_STITCH_FAILED'
  | 'IMAGE_CHARACTERS_REQUIRED'
  | 'IMAGE_MULTIPLE_PLAYERS'
  | 'IMAGE_BUILD_FAILED';

export class ImageError extends Error {
  readonly code: ImageErrorCode;

  constructor(code: ImageErrorCode, message: string) {
    super(message);
    this.name = 'ImageError';
    this.code = code;
  }
}
