'use strict';

const http = require('http');
const aws = require('aws-sdk');
const expect = require('chai').expect;

const utils = require('../../src');

// An example destination and S3 failure, not production data.
const DESTINATION = { bucketName: 'test-bucket', keyPrefix: 'unit/', key: 'unit/upload-error.json' };
const DESTINATION_URL = 's3://test-bucket/unit/upload-error.json';
const FAILURE_CODE = 'AccessDenied';
const FAILURE_MESSAGE = 'Access Denied';
const WRAPPED_MESSAGE = `${DESTINATION_URL} upload failed: ${FAILURE_MESSAGE}`;
const ACCESS_DENIED_XML = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${FAILURE_CODE}</Code><Message>${FAILURE_MESSAGE}</Message></Error>`;

const originalS3 = aws.S3;

const createUploadFailure = () => Object.assign(new Error(FAILURE_MESSAGE), { code: FAILURE_CODE });

/**
 * Replaces aws.S3 with a stub whose upload calls back with `uploadFailure`, either at once or,
 * like ManagedUpload, only after reading its Body to the end.
 */
function installFailingS3Stub({ uploadFailure, failsAfterBodyEnds }) {
	const uploadState = { isBodyDestroyedAtFailure: null };

	aws.S3 = function S3Stub() {
		return {
			upload(params, options, cb) {
				const failUpload = () => setImmediate(() => {
					uploadState.isBodyDestroyedAtFailure = params.Body.destroyed;

					cb(uploadFailure);
				});

				if (failsAfterBodyEnds) {
					params.Body.on('end', failUpload);

					params.Body.resume();
				}
				else {
					failUpload();
				}

				return { on() {} };
			}
		};
	};

	return uploadState;
}

/**
 * Replaces aws.S3 with a stub whose upload never calls back and whose Body fails with `bodyFailure`.
 */
function installFailingBodyS3Stub(bodyFailure) {
	aws.S3 = function S3Stub() {
		return {
			upload(params) {
				setImmediate(() => params.Body.destroy(bodyFailure));

				return { on() {} };
			}
		};
	};
}

const recordCalls = calls => (...args) => calls.push(args);

const expectWrappedUploadFailure = (error, uploadFailure) => {
	expect(error).to.be.an.instanceOf(Error);

	expect(error.message).to.equal(WRAPPED_MESSAGE);

	expect(error.code).to.equal(FAILURE_CODE);

	expect(error.cause).to.equal(uploadFailure);
};

describe('createWriteStream() upload failure', () => {

	afterEach(() => {
		aws.S3 = originalS3;
	});

	it('should emit an error naming the destination and call cb once with it when throwError is true', done => {
		const uploadFailure = createUploadFailure();

		installFailingS3Stub({ uploadFailure, failsAfterBodyEnds: false });

		const cbCalls = [];

		const stream = utils.createWriteStream(DESTINATION, recordCalls(cbCalls), true);

		stream.on('error', streamError => setImmediate(() => {
			expectWrappedUploadFailure(streamError, uploadFailure);

			expect(cbCalls).to.have.length(1);

			expect(cbCalls[0][0]).to.equal(streamError);

			done();
		}));

		stream.write('payload');
	});

	it('should emit the error when the upload fails after the written data ended', done => {
		const uploadFailure = createUploadFailure();

		const uploadState = installFailingS3Stub({ uploadFailure, failsAfterBodyEnds: true });

		const cbCalls = [];

		const stream = utils.createWriteStream(DESTINATION, recordCalls(cbCalls), true);

		stream.on('error', streamError => setImmediate(() => {
			expect(uploadState.isBodyDestroyedAtFailure).to.equal(true);

			expectWrappedUploadFailure(streamError, uploadFailure);

			expect(cbCalls).to.have.length(1);

			done();
		}));

		stream.end('payload');
	});

	it('should pass the original error to cb once and emit no error when throwError is false', done => {
		const uploadFailure = createUploadFailure();

		installFailingS3Stub({ uploadFailure, failsAfterBodyEnds: true });

		const streamErrors = [];

		const stream = utils.createWriteStream(DESTINATION, (...cbArgs) => setImmediate(() => {
			expect(cbArgs).to.deep.equal([uploadFailure, undefined]);

			expect(streamErrors).to.have.length(0);

			done();
		}));

		stream.on('error', recordCalls(streamErrors));

		stream.end('payload');
	});
});

describe('createWriteArrayStream() upload failure', () => {

	afterEach(() => {
		aws.S3 = originalS3;
	});

	it('should emit the wrapped error on the returned stream and call cb once when throwError is true', done => {
		const uploadFailure = createUploadFailure();

		installFailingS3Stub({ uploadFailure, failsAfterBodyEnds: true });

		const cbCalls = [];

		const stream = utils.createWriteArrayStream(DESTINATION, recordCalls(cbCalls), true);

		stream.on('error', streamError => setImmediate(() => {
			expectWrappedUploadFailure(streamError, uploadFailure);

			expect(cbCalls).to.have.length(1);

			expect(cbCalls[0][0]).to.equal(streamError);

			done();
		}));

		stream.write({ id: 1 });

		stream.end();
	});

	it('should pass the original error to cb once and emit no error on the returned stream when throwError is false', done => {
		const uploadFailure = createUploadFailure();

		installFailingS3Stub({ uploadFailure, failsAfterBodyEnds: true });

		const streamErrors = [];

		const stream = utils.createWriteArrayStream(DESTINATION, (...cbArgs) => setImmediate(() => {
			expect(cbArgs).to.deep.equal([uploadFailure, undefined]);

			expect(streamErrors).to.have.length(0);

			done();
		}));

		stream.on('error', recordCalls(streamErrors));

		stream.end();
	});

	it('should not forward a write stream error to the returned stream when throwError is false', done => {
		const bodyFailure = new Error('example body failure');

		installFailingBodyS3Stub(bodyFailure);

		const streamErrors = [];

		const stream = utils.createWriteArrayStream(DESTINATION, (...cbArgs) => setImmediate(() => {
			expect(cbArgs).to.deep.equal([bodyFailure]);

			expect(streamErrors).to.have.length(0);

			done();
		}));

		stream.on('error', recordCalls(streamErrors));
	});
});

describe('createWriteStream() upload failure through the aws-sdk ManagedUpload', () => {

	let server;

	before(done => {
		server = http.createServer((request, response) => {
			request.resume();

			request.on('end', () => {
				response.writeHead(403, { 'Content-Type': 'application/xml' });

				response.end(ACCESS_DENIED_XML);
			});
		});

		server.listen(0, '127.0.0.1', done);
	});

	after(done => server.close(done));

	beforeEach(() => {
		const endpoint = `http://127.0.0.1:${server.address().port}`;

		const LocalS3 = function LocalS3() {
			return new originalS3({
				endpoint,
				s3ForcePathStyle: true,
				region: 'us-east-1',
				maxRetries: 0,
				accessKeyId: 'example-key-id',
				secretAccessKey: 'example-secret'
			});
		};

		// s3.upload() constructs its ManagedUpload through aws.S3, the stub included.
		aws.S3 = Object.assign(LocalS3, { ManagedUpload: originalS3.ManagedUpload });
	});

	afterEach(() => {
		aws.S3 = originalS3;
	});

	it('should call cb once although ManagedUpload calls back again for the emitted error', done => {
		const cbCalls = [];

		const stream = utils.createWriteStream(DESTINATION, recordCalls(cbCalls), true);

		stream.on('error', streamError => setImmediate(() => {
			expect(streamError.message).to.equal(WRAPPED_MESSAGE);

			expect(streamError.code).to.equal(FAILURE_CODE);

			expect(cbCalls).to.have.length(1);

			done();
		}));

		stream.end('payload');
	});

	it('should call cb once with the Body error and emit no wrapped error when throwError is true', done => {
		const bodyFailure = new Error('example body failure');

		const cbCalls = [];

		const stream = utils.createWriteStream(DESTINATION, recordCalls(cbCalls), true);

		const streamErrors = [];

		stream.on('error', recordCalls(streamErrors));

		stream.destroy(bodyFailure);

		setTimeout(() => {
			expect(cbCalls).to.deep.equal([[bodyFailure]]);

			expect(streamErrors).to.deep.equal([[bodyFailure]]);

			expect(stream.writing).to.equal(false);

			done();
		}, 50);
	});

	it('should still call cb for the Body error and for the ManagedUpload callback when throwError is false', done => {
		const bodyFailure = new Error('example body failure');

		const cbCalls = [];

		const stream = utils.createWriteStream(DESTINATION, recordCalls(cbCalls));

		stream.destroy(bodyFailure);

		setTimeout(() => {
			expect(cbCalls).to.deep.equal([[bodyFailure], [bodyFailure, undefined]]);

			expect(stream.writing).to.equal(false);

			done();
		}, 50);
	});

	it('should forward a Body error once to the stream createWriteArrayStream returns when throwError is true', done => {
		const bodyFailure = new Error('example body failure');

		const uploadBodies = [];

		aws.S3.ManagedUpload = function RecordedManagedUpload(options) {
			uploadBodies.push(options.params.Body);

			return new originalS3.ManagedUpload(options);
		};

		const cbCalls = [];

		const stream = utils.createWriteArrayStream(DESTINATION, recordCalls(cbCalls), true);

		const streamErrors = [];

		stream.on('error', recordCalls(streamErrors));

		uploadBodies[0].destroy(bodyFailure);

		setTimeout(() => {
			expect(streamErrors).to.deep.equal([[bodyFailure]]);

			expect(cbCalls).to.deep.equal([[bodyFailure]]);

			done();
		}, 50);
	});
});
