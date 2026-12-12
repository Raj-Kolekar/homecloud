import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signRequest, uriEncode } from '../src/storage/sigv4.ts';

// AWS documentation example "GET Object" (Signature Version 4, header-based authentication).
test('sigv4 matches the AWS documentation example', () => {
  const h = signRequest({
    method: 'GET', path: '/test.txt',
    headers: { host: 'examplebucket.s3.amazonaws.com', range: 'bytes=0-9' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    creds: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1' },
    date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(h.authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('uriEncode keeps slashes in paths and encodes the rest like S3', () => {
  assert.equal(uriEncode('/photos/my file (1).jpg', true), '/photos/my%20file%20%281%29.jpg');
  assert.equal(uriEncode('a/b'), 'a%2Fb');
});
