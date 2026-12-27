import { describe, expect, it } from 'vitest';
import { assertSupportsTransactions, transactionSupportProblem, unreachableMembersProblem } from '../lib/mongoDeployment.js';

describe('transactionSupportProblem', () => {
    it('accepts the primary of a replica set', () => {
        expect(transactionSupportProblem({ setName: 'rs0', isWritablePrimary: true })).toBeNull();
    });

    it('accepts a sharded cluster router', () => {
        expect(transactionSupportProblem({ msg: 'isdbgrid', isWritablePrimary: true })).toBeNull();
    });

    it('names the fix for a standalone server', () => {
        const problem = transactionSupportProblem({ isWritablePrimary: true });
        expect(problem).toMatch(/standalone/);
        expect(problem).toMatch(/docker rm -f gtd-test-mongo && \.\/scripts\/start-test-mongo\.sh/);
    });

    it('says a replica set started with --replSet was never initiated', () => {
        // Such a mongod answers hello with neither a set name nor a primary flag, and says so itself.
        const problem = transactionSupportProblem({ isWritablePrimary: false, info: 'Does not have a valid replica set config' });
        expect(problem).toMatch(/never initiated/);
        expect(problem).toMatch(/start-test-mongo\.sh/);
    });

    it('says a replica set has no primary', () => {
        expect(transactionSupportProblem({ setName: 'rs0', isWritablePrimary: false })).toMatch(/no primary/);
    });
});

describe('unreachableMembersProblem', () => {
    it('names the members the driver was sent to and the fix', () => {
        const problem = unreachableMembersProblem(['4b3168506bbe:27017']);
        expect(problem).toMatch(/4b3168506bbe:27017/);
        expect(problem).toMatch(/start-test-mongo\.sh/);
    });
});

describe('assertSupportsTransactions', () => {
    it('passes on the Mongo the suite runs against', async () => {
        await expect(assertSupportsTransactions(process.env.MONGO_DB_URL ?? '')).resolves.toBeUndefined();
    });

    it('says so, without the address, when nothing answers', async () => {
        // Port 9 (discard) on loopback: nothing listens there.
        const refused = assertSupportsTransactions('mongodb://user:secret@127.0.0.1:9', { timeoutMs: 500 });
        await expect(refused).rejects.toThrow(/No MongoDB answers/);
        await expect(refused).rejects.not.toThrow(/secret|127\.0\.0\.1/);
    });
});
