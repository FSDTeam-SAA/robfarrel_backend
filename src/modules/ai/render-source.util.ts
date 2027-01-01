/**
 * Phone photos are often stored sideways with a rotation flag, and can be larger than the AI models
 * accept. Any Cloudinary transformation applies that flag, so the AI gets an upright photo of a
 * safe size. Other URLs, and ones that already carry a transformation, are left alone.
 */
const UPRIGHT = 'c_limit,w_2560,h_2560/q_90/f_jpg';
const ORIGINAL = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(v\d+\/.+)$/;

export const renderSourceUrl = (url: string) => url.replace(ORIGINAL, `$1${UPRIGHT}/$2`);

/** The request as sent to the AI service; the stored one keeps the original photo URLs. */
export function withRenderSources<T extends Record<string, any>>(request: T): T {
  if (!Array.isArray(request.images)) return request;
  return {
    ...request,
    images: request.images.map((image) =>
      image?.url && image.kind !== 'floor_plan' ? { ...image, url: renderSourceUrl(image.url) } : image,
    ),
  };
}
