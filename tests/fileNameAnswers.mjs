// A valid answer whose Content-Disposition follows its Content-Length and names
// a file in bytes beyond ASCII, for the tests of both proxies. In that order
// Node re-encodes the value as it writes it, so `received` is what a client
// gets, not what was sent. Every string holds bytes (latin1).
const disposition = (name) => `attachment; filename="${name}"`;

export const FILE_NAME_ANSWERS = [
  { name: 'a Latin-1 name', sent: disposition('caf\xe9.txt'), received: disposition('caf\xfd.txt') },
  { name: 'a CJK name in raw UTF-8', sent: disposition(Buffer.from('日本.txt').toString('latin1')), received: disposition('\xe5\x2c.txt') },
];
export const fileNameAnswer = ({ sent }, status = '200 OK') => `HTTP/1.1 ${status}\r\ncontent-length: 4\r\ncontent-disposition: ${sent}\r\n\r\nbody`;
