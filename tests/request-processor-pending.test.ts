import { describe, it, expect, vi } from 'vitest';
import { ParseError } from '@webergency-utils/typechecker/runtime';

vi.mock( '@webergency-utils/typechecker/runtime/validators', async () =>
{
    const actual = await vi.importActual<typeof import( '@webergency-utils/typechecker/runtime/validators' )>( '@webergency-utils/typechecker/runtime/validators' );

    return {
        ...actual,
        runWithAsyncValidationCollector : ( ctx: any, pending: Promise<void>[], fn: () => any ) =>
        {
            pending.push( Promise.resolve());

            return actual.runWithAsyncValidationCollector( ctx, pending, fn );
        }
    };
});

import { ApplicationRegistry, runWithRegistry } from '../src/core/registry.js';
import { RequestProcessor } from '../src/core/request-processor.js';

describe( 'RequestProcessor pending ParseError cleanup (L667, L698)', () =>
{
    it( 'drains pending async validation tasks when parser rejects or throws ParseError', async () =>
    {
        const reg = new ApplicationRegistry();
        reg.registerController( 'PendCtrl', { handle : () => 'ok' });

        await runWithRegistry( reg, async () =>
        {
            // Async ParseError rejection with non-empty pending array -> L667
            const r1 = await RequestProcessor.execute({
                controller   : 'PendCtrl',
                methodName   : 'handle',
                httpMethod   : 'GET',
                path         : '/p1',
                guards       : [],
                interceptors : [],
                middlewares  : [],
                meta         : {},
                params       : [{
                    source : 'Query',
                    name   : 'a',
                    parser : () => Promise.reject( new ParseError( 'a', 'bad-async' ))
                }]
            } as any, new Request( 'http://localhost/p1?a=1' ));
            expect( r1.status ).toBe( 400 );

            // Sync ParseError throw with non-empty pending array -> L698
            const r2 = await RequestProcessor.execute({
                controller   : 'PendCtrl',
                methodName   : 'handle',
                httpMethod   : 'GET',
                path         : '/p2',
                guards       : [],
                interceptors : [],
                middlewares  : [],
                meta         : {},
                params       : [{
                    source : 'Query',
                    name   : 'a',
                    parser : () => { throw new ParseError( 'a', 'bad-sync' ) }
                }]
            } as any, new Request( 'http://localhost/p2?a=1' ));
            expect( r2.status ).toBe( 400 );
        });
    });
});
