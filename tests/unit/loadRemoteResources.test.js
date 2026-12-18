'use strict';

const { Readable } = require('stream');
const aws = require('aws-sdk');
const expect = require('chai').expect;

// Stub aws.S3 so loadJson runs offline: getObject serves the JSON stored under
// "<bucket>/<key>", or the raw text in s3RawBodies under the same key, and records
// every request, so a test can assert which settings were downloaded and which
// were left alone.
const originalS3 = aws.S3;
let s3Objects;
let s3RawBodies;
let getObjectCalls;

function installS3Stub() {
	s3Objects = {};
	s3RawBodies = {};
	getObjectCalls = [];
	aws.S3 = function S3Stub() {
		return {
			getObject(params) {
				getObjectCalls.push(params);

				const objectKey = `${params.Bucket}/${params.Key}`;

				const body = objectKey in s3RawBodies ? s3RawBodies[objectKey] : JSON.stringify(s3Objects[objectKey]);

				return { createReadStream: () => Readable.from([Buffer.from(body)]) };
			}
		};
	};
}

function restoreS3() {
	aws.S3 = originalS3;
}

const utils = require('../../src');

describe('loadRemoteResources()', () => {

	beforeEach(installS3Stub);
	afterEach(restoreS3);

	// The step setting of production run 6b1964b4239fe5001c6cd124: a step
	// setting left empty reaches the engine as null.
	it('should leave a null setting as null and still load the others', async () => {
		s3Objects['test-bucket/settings/statuses.json'] = ['Active', 'Pending'];

		const input = {
			transactionStatuses: null,
			listingStatuses: { $src: 's3://test-bucket/settings/statuses.json' }
		};

		const resolved = await utils.loadRemoteResources(input, ['transactionStatuses', 'listingStatuses']);

		expect(resolved).to.deep.equal({
			transactionStatuses: null,
			listingStatuses: ['Active', 'Pending']
		});
	});

	it('should replace a { $src } setting with the JSON it points to', async () => {
		s3Objects['test-bucket/settings/mapping.json'] = { status: 'Closed' };

		const resolved = await utils.loadRemoteResources(
			{ mapping: { $src: 's3://test-bucket/settings/mapping.json' } },
			'mapping'
		);

		expect(resolved).to.deep.equal({ mapping: { status: 'Closed' } });

		expect(getObjectCalls).to.deep.equal([{ Bucket: 'test-bucket', Key: 'settings/mapping.json', Range: undefined }]);
	});

	it('should replace a plain s3:// string setting with the JSON it points to', async () => {
		s3Objects['test-bucket/settings/agents.json'] = [{ id: 'agent-1' }];

		const resolved = await utils.loadRemoteResources({ agents: 's3://test-bucket/settings/agents.json' }, ['agents']);

		expect(resolved).to.deep.equal({ agents: [{ id: 'agent-1' }] });
	});

	// An example of a settings file cut short in the middle of a string value.
	it('should reject, naming the file, when one referenced file is not valid JSON', async () => {
		s3Objects['test-bucket/settings/mapping.json'] = { status: 'Closed' };

		s3RawBodies['test-bucket/settings/agents.json'] = '[{"id":"agent-';

		const loading = utils.loadRemoteResources(
			{
				mapping: { $src: 's3://test-bucket/settings/mapping.json' },
				agents: { $src: 's3://test-bucket/settings/agents.json' }
			},
			['mapping', 'agents']
		);

		const error = await loading.then(() => null, rejection => rejection);

		expect(error).to.be.instanceOf(Error);

		expect(error.message).to.match(/^s3:\/\/test-bucket\/settings\/agents\.json is not valid JSON \(14 bytes read\): /);
	});

	it('should leave settings that are not remote resources unchanged without downloading', async () => {
		const input = {
			note: 'https://example.com/statuses.json',
			limit: 25,
			enabled: false,
			statuses: ['Active', 'Pending'],
			filter: { status: 'Active' }
		};

		const resolved = await utils.loadRemoteResources(input, Object.keys(input));

		expect(resolved).to.deep.equal({
			note: 'https://example.com/statuses.json',
			limit: 25,
			enabled: false,
			statuses: ['Active', 'Pending'],
			filter: { status: 'Active' }
		});

		expect(getObjectCalls).to.deep.equal([]);
	});
});
