'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const aws = require('aws-sdk');
const expect = require('chai').expect;

const utils = require('../../src');

const S3_URL = 's3://test-bucket/step/input.json';

const originalS3 = aws.S3;

const waitForPendingEvents = () => new Promise(resolve => setTimeout(resolve, 20));

const waitForReadingToStop = async fileStream => {
	let bytesReadBefore;

	do {
		bytesReadBefore = fileStream.bytesRead;

		await new Promise(resolve => setTimeout(resolve, 100));
	} while (fileStream.bytesRead === 0 || fileStream.bytesRead !== bytesReadBefore);
};

/**
 * Collects what a record stream gives until its first 'end' or 'error', and any event late after it.
 */
const readToEnd = async recordStream => {
	const outcome = { records: [], errors: [], endCount: 0 };

	recordStream.on('data', record => outcome.records.push(record));

	await new Promise(resolve => {
		recordStream.on('error', error => {
			outcome.errors.push(error);

			resolve();
		});

		recordStream.on('end', () => {
			outcome.endCount++;

			resolve();
		});
	});

	await waitForPendingEvents();

	return outcome;
};

const installS3Source = () => {
	const sourceStream = new PassThrough();

	aws.S3 = function S3Stub() {
		return { getObject: () => ({ createReadStream: () => sourceStream }) };
	};

	return sourceStream;
};

describe('createReadArrayStream()', () => {

	let filePath;
	let fileUrl;

	beforeEach(() => {
		filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'read-array-')), 'input.json');

		fileUrl = `file://${filePath}`;
	});

	afterEach(() => {
		fs.rmSync(path.dirname(filePath), { recursive: true, force: true });

		aws.S3 = originalS3;
	});

	const readFile = body => {
		fs.writeFileSync(filePath, body);

		return readToEnd(utils.createReadArrayStream(fileUrl));
	};

	const readFileInSmallChunks = body => {
		const originalCreateReadStream = fs.createReadStream;

		fs.createReadStream = (file, options) => originalCreateReadStream(file, { ...options, highWaterMark: 5 });

		return readFile(body).finally(() => {
			fs.createReadStream = originalCreateReadStream;
		});
	};

	describe('a file that is cut short', () => {

		const expectCutShort = (outcome, { records, bytesRead }) => {
			expect(outcome.records).to.deep.equal(records);

			expect(outcome.errors.map(error => error.message)).to.deep.equal([
				`${fileUrl} is not valid JSON (${bytesRead} bytes read): Unexpected end of JSON input`
			]);

			expect(outcome.endCount).to.equal(0);
		};

		it('should fail when it is cut inside a record', async () => {
			const outcome = await readFile('[{"id":1},{"id":2},{"id":3,"na');

			expectCutShort(outcome, { records: [{ id: 1 }, { id: 2 }], bytesRead: 30 });
		});

		it('should fail when it is cut right after a record', async () => {
			const outcome = await readFile('[{"id":1},{"id":2}');

			expectCutShort(outcome, { records: [{ id: 1 }, { id: 2 }], bytesRead: 18 });
		});

		it('should fail when it is cut after the comma between two records', async () => {
			const outcome = await readFile('[{"id":1},{"id":2},');

			expectCutShort(outcome, { records: [{ id: 1 }, { id: 2 }], bytesRead: 19 });
		});

		it('should fail when it is cut right after the opening bracket', async () => {
			const outcome = await readFile('[');

			expectCutShort(outcome, { records: [], bytesRead: 1 });
		});

		it('should fail, counting bytes, when it is cut inside a multi-byte character', async () => {
			const body = Buffer.from('[{"id":1},{"note":"привіт').slice(0, -1);

			const outcome = await readFile(body);

			expectCutShort(outcome, { records: [{ id: 1 }], bytesRead: 30 });
		});

		it('should fail when only brackets inside a string close the array', async () => {
			const outcome = await readFile('[{"id":1},"}]');

			expectCutShort(outcome, { records: [{ id: 1 }], bytesRead: 13 });
		});

		it('should fail when only an escaped quote ends the string', async () => {
			const outcome = await readFile('[{"id":1},"\\"]');

			expectCutShort(outcome, { records: [{ id: 1 }], bytesRead: 14 });
		});

		it('should fail when a single object is cut after one of its values', async () => {
			const outcome = await readFile('{"first":{"id":1},"second":true');

			expectCutShort(outcome, { records: [{ id: 1 }, true], bytesRead: 31 });
		});

		it('should fail when it is cut inside a string that is split over many chunks', async () => {
			const outcome = await readFileInSmallChunks('["a text longer than one chunk ]');

			expectCutShort(outcome, { records: [], bytesRead: 32 });
		});

		it('should fail when a text with no array is cut inside a string', async () => {
			const outcome = await readFile('"unterminated');

			expectCutShort(outcome, { records: [], bytesRead: 13 });
		});

		it('should name the address of a { $src } source', async () => {
			fs.writeFileSync(filePath, '[{"id":1},');

			const outcome = await readToEnd(utils.createReadArrayStream({ $src: fileUrl }));

			expectCutShort(outcome, { records: [{ id: 1 }], bytesRead: 10 });
		});
	});

	describe('a file that is complete', () => {

		const expectRecords = (outcome, records) => {
			expect(outcome).to.deep.equal({ records, errors: [], endCount: 1 });
		};

		it('should give every record, whatever the strings hold and the chunks split', async () => {
			const records = [
				{ id: 1, note: 'quote " bracket [ brace { backslash \\' },
				{ id: 2, note: 'привіт €100 🙂', tags: [['a'], {}] },
				'text ]',
				3,
				true
			];

			expectRecords(await readFile(JSON.stringify(records)), records);

			expectRecords(await readFileInSmallChunks(JSON.stringify(records)), records);
		});

		// createWriteArrayStream writes this body when it receives no records.
		it('should give no records for an empty array', async () => {
			expectRecords(await readFile('[\n\n]\n'), []);
		});

		// A step that stores a response with no body leaves an empty file: it means "no records".
		it('should give no records and no error for an empty file', async () => {
			expectRecords(await readFile(''), []);

			expectRecords(await readFile('\n'), []);
		});

		it('should still give the values of a single object', async () => {
			expectRecords(await readFile('{"first":{"id":1},"second":2}\n'), [{ id: 1 }, 2]);
		});

		it('should still read JSON values that follow each other', async () => {
			expectRecords(await readFile('[{"id":1}]\n[{"id":2}]\n'), [{ id: 1 }, { id: 2 }]);
		});
	});

	describe('the source stream', () => {

		it('should give a read failure once, as an error of the returned stream, and be released', async () => {
			const sourceStream = installS3Source();

			const reading = readToEnd(utils.createReadArrayStream(S3_URL));

			const readFailure = new Error('Stream content length mismatch. Received 10 of 20 bytes.');

			sourceStream.write('[{"id":1},');

			await waitForPendingEvents();

			sourceStream.emit('error', readFailure);

			expect(sourceStream.destroyed).to.equal(true);

			// The AWS SDK ends its stream after it emits this error, and a read that times out gives a second one.
			sourceStream.end();

			sourceStream.emit('error', new Error('aborted'));

			const outcome = await reading;

			expect(outcome).to.deep.equal({ records: [{ id: 1 }], errors: [readFailure], endCount: 0 });
		});

		it('should throw a failure that the caller does not listen for', () => {
			const sourceStream = installS3Source();

			utils.createReadArrayStream(S3_URL);

			const readFailure = new Error('The specified key does not exist.');

			expect(() => sourceStream.emit('error', readFailure)).to.throw(readFailure);
		});

		it('should be released, with one error, when the body has a syntax error and is also cut short', async () => {
			const sourceStream = installS3Source();

			const reading = readToEnd(utils.createReadArrayStream(S3_URL));

			sourceStream.end('[{"id":1},{"id":x');

			const outcome = await reading;

			expect(outcome.records).to.deep.equal([{ id: 1 }]);

			expect(outcome.errors).to.have.length(1);

			expect(outcome.endCount).to.equal(0);

			expect(sourceStream.destroyed).to.equal(true);
		});

		it('should be released, with no error, when the reader stops early', async () => {
			const sourceStream = installS3Source();

			const recordStream = utils.createReadArrayStream(S3_URL);

			const errors = [];

			recordStream.on('error', error => errors.push(error));

			recordStream.once('data', () => recordStream.destroy());

			sourceStream.write('[{"id":1},');

			await waitForPendingEvents();

			expect(sourceStream.destroyed).to.equal(true);

			sourceStream.end();

			// The AWS SDK does not know that the reader stopped, so its request still times out.
			sourceStream.emit('error', new Error('Connection timed out after 120000ms'));

			await waitForPendingEvents();

			expect(errors).to.deep.equal([]);
		});

		it('should wait while the reader is paused, then give every record', async () => {
			const records = Array.from({ length: 20000 }, (_, id) => ({ id, note: 'a record of some length' }));

			fs.writeFileSync(filePath, JSON.stringify(records));

			let fileStream;

			const originalCreateReadStream = fs.createReadStream;

			fs.createReadStream = file => {
				fileStream = originalCreateReadStream(file);

				return fileStream;
			};

			const recordStream = utils.createReadArrayStream(fileUrl);

			fs.createReadStream = originalCreateReadStream;

			recordStream.pause();

			const reading = readToEnd(recordStream);

			await waitForReadingToStop(fileStream);

			expect(fileStream.bytesRead).to.be.below(fs.statSync(filePath).size / 2);

			recordStream.resume();

			expect((await reading).records).to.deep.equal(records);
		});
	});
});
