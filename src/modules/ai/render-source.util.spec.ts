import { renderSourceUrl, withRenderSources } from './render-source.util';

const PHOTO = 'https://res.cloudinary.com/demo/image/upload/v17/props/a.jpg';
const UPRIGHT =
  'https://res.cloudinary.com/demo/image/upload/c_limit,w_2560,h_2560/q_90/f_jpg/v17/props/a.jpg';

describe('render sources', () => {
  it('asks Cloudinary for an upright photo of a safe size', () => {
    expect(renderSourceUrl(PHOTO)).toBe(UPRIGHT);
  });

  it('leaves other and already transformed URLs alone', () => {
    for (const url of [UPRIGHT, 'https://bucket.s3.amazonaws.com/a.jpg']) {
      expect(renderSourceUrl(url)).toBe(url);
    }
  });

  it('keeps the original request and floor plans as they are', () => {
    const request = { images: [{ url: PHOTO, kind: 'space_photo' }, { url: PHOTO, kind: 'floor_plan' }] };
    const sent = withRenderSources(request);
    expect(sent.images.map((image) => image.url)).toEqual([UPRIGHT, PHOTO]);
    expect(request.images[0].url).toBe(PHOTO);
    expect(withRenderSources({ concept_id: 'x' })).toEqual({ concept_id: 'x' });
  });
});
