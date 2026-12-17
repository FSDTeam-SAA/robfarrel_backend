import { detectKind } from './file-signature.util';

describe('detectKind', () => {
  it.each([
    ['jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'a.jpg'],
    ['png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'a.png'],
    ['pdf', Buffer.from('%PDF-1.7'), 'a.pdf'],
    ['dwg', Buffer.from('AC1032\0\0'), 'a.dwg'],
    ['dxf', Buffer.from('  0\r\nSECTION\r\n'), 'a.dxf'],
  ])('recognises %s', (kind, head, name) => expect(detectKind(head, name)).toBe(kind));

  it('rejects a web page or script that only pretends to be an image', () => {
    expect(detectKind(Buffer.from('<html><script>'), 'photo.jpg')).toBeNull();
    expect(detectKind(Buffer.from('<svg onload=1>'), 'plan.dxf')).toBeNull();
    expect(detectKind(Buffer.alloc(0), 'empty.png')).toBeNull();
  });
});
