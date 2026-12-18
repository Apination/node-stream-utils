'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const aws = require('aws-sdk');
const expect = require('chai').expect;

const utils = require('../../src');

// An example of a JSON body cut short in the middle of a string value.
const TRUNCATED_BODY = '{"a":"unterminated';

const originalS3 = aws.S3;

const captureRejection = promise => promise.then(
	value => {
		throw new Error('expected a rejection, got ' + JSON.stringify(value));
	},
	error => error
);

const readJsonParseErrorMessage = text => {
	try {
		JSON.parse(text);
	}
	catch (parseError) {
		return parseError.message;
	}
};

describe('loadJson() invalid body', () => {

	let filePath;

	beforeEach(() => {
		filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'load-json-')), 'payload.json');
	});

	afterEach(() => {
		fs.rmSync(path.dirname(filePath), { recursive: true, force: true });

		aws.S3 = originalS3;
	});

	it('should reject a cut-short body with an error naming the source, the bytes read and the parser message', async () => {
		fs.writeFileSync(filePath, TRUNCATED_BODY);

		const url = `file://${filePath}`;

		const error = await captureRejection(utils.loadJson(url));

		expect(error.message).to.equal(`${url} is not valid JSON (18 bytes read): ${readJsonParseErrorMessage(TRUNCATED_BODY)}`);

		expect(error.cause).to.be.instanceOf(SyntaxError);
	});

	it('should reject an empty body with an error naming the source and 0 bytes read', async () => {
		fs.writeFileSync(filePath, '');

		const url = `file://${filePath}`;

		const error = await captureRejection(utils.loadJson(url));

		expect(error.message).to.equal(`${url} is not valid JSON (0 bytes read): ${readJsonParseErrorMessage('')}`);
	});

	it('should resolve a valid body to the parsed value', async () => {
		fs.writeFileSync(filePath, '{"a":"complete"}');

		const result = await utils.loadJson(`file://${filePath}`);

		expect(result).to.deep.equal({ a: 'complete' });
	});

	it('should reject with the stream\'s own error and not throw on a late end after it', async () => {
		const stream = new EventEmitter();

		aws.S3 = function S3Stub() {
			return { getObject: () => ({ createReadStream: () => stream }) };
		};

		const streamError = new Error('The specified key does not exist.');

		const loading = utils.loadJson('s3://test-bucket/settings/mapping.json');

		stream.emit('error', streamError);

		stream.emit('data', Buffer.from(TRUNCATED_BODY));

		expect(() => stream.emit('end')).to.not.throw();

		expect(await captureRejection(loading)).to.equal(streamError);
	});
});
