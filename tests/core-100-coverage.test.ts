import { describe, it, expect } from 'vitest';
import { Context } from '../src/core/context.js';
import { ApplicationRegistry } from '../src/core/registry.js';
import { Scope } from '../src/decorators.js';
import { Router } from '../src/core/router.js';
import { ServerRequest } from '../src/core/server-request.js';
import { ForwardIntent, SeoFallthrough, ServerResponse } from '../src/core/types.js';

describe( 'core 100% coverage', () =>
{
    describe( 'router', () =>
    {
        it( 'covers fast segment matcher rejection branches and multi-param mismatch', () =>
        {
            const router = new Router();
            const ep = ( p: string ) => ({ controller : 'C', methodName : 'm', httpMethod : 'GET', path : p, params : [], guards : [], interceptors : [], middlewares : [], meta : {} }) as any;

            // Non-slash separator between params, trailing slash on param route, static route
            router.add( ep( '/a/:x-:y' ));
            router.add( ep( '/t/:x/' ));
            router.add( ep( '/static' ));
            router.add( ep( '/u/:id/p/:pid/end' ));
            // Non-slash text after param with literal suffix (hits tok.value doesn't start with '/')
            router.add( ep( '/f/:name.json' ));

            // Exercise multi-param fast matcher returning null
            expect( router.find( 'GET', '/u/1/p/2/wrong' )).toBeNull();
            expect( router.find( 'GET', '/u/' )).toBeNull();
            expect( router.find( 'GET', '/u/1/p/2/end' )?.params ).toEqual({ id : '1', pid : '2' });
            expect( router.find( 'GET', '/f/doc.json' )?.params ).toEqual({ name : 'doc' });
        });
    });

    describe( 'server-request', () =>
    {
        it( 'covers numeric JSON sniff, subclass instanceof, declared/urlencoded/unknown sniffing, and quoted cookie values', async () =>
        {
            const makeRawReq = ( bodyText: string, ct?: string ) =>
                ({
                    url         : 'http://localhost/',
                    method      : 'POST',
                    headers     : new Headers( ct ? { 'content-type' : ct } : undefined ),
                    arrayBuffer : async () => new TextEncoder().encode( bodyText ).buffer
                }) as unknown as Request;

            // Numeric JSON syntax sniffing
            const numReq = new ServerRequest( makeRawReq( '-42.5e+2' ));
            expect( await numReq.tryGetWireText()).toEqual({ kind : 'json', text : '-42.5e+2' });

            // Subclass Symbol.hasInstance branch
            class SubReq extends ServerRequest {}
            expect( numReq instanceof SubReq ).toBe( false );
            expect( new SubReq( new Request( 'http://localhost/' )) instanceof SubReq ).toBe( true );

            // Declared non-json/non-urlencoded returns undefined from tryGetWireText
            const plainDeclared = new ServerRequest( makeRawReq( 'hello', 'text/plain' ));
            expect( await plainDeclared.tryGetWireText()).toBeUndefined();

            // Undeclared urlencoded body sniffing
            const urlReq = new ServerRequest( makeRawReq( 'a=1&b=2' ));
            expect( await urlReq.tryGetWireText()).toEqual({ kind : 'urlencoded', text : 'a=1&b=2' });

            // Undeclared unknown body returns undefined
            const unkReq = new ServerRequest( makeRawReq( 'just-plain-text' ));
            expect( await unkReq.tryGetWireText()).toBeUndefined();

            // tryGetJsonText when preParsedBody already set (#hasJson === true)
            const preReq = new ServerRequest( new Request( 'http://localhost/' ), { preParsedBody : { a : 1 } });
            expect( await preReq.tryGetJsonText()).toBeUndefined();

            // Quoted cookie value stripping
            const cookieReq = new ServerRequest( new Request( 'http://localhost/', {
                headers : { cookie : 'session="abc123"' }
            }));
            expect( cookieReq.cookie( 'session' )).toBe( 'abc123' );
        });
    });

    describe( 'types', () =>
    {
        it( 'covers subclass instanceof for SeoFallthrough/ForwardIntent, headersSet getter, null body, and non-TypeError rethrow', () =>
        {
            // Subclass Symbol.hasInstance
            class SubFall extends SeoFallthrough {}
            class SubFwd extends ForwardIntent {}
            expect( new SeoFallthrough() instanceof SubFall ).toBe( false );
            expect( new ForwardIntent({ method : 'GET', path : '/' }) instanceof SubFwd ).toBe( false );

            // headersSet getter
            const sr = new ServerResponse();
            expect( sr.headersSet ).toBe( false );
            sr.header( 'x-a', '1' );
            expect( sr.headersSet ).toBe( true );

            // toResponse with explicit null body
            const nullSr = new ServerResponse();
            nullSr.status( 200 ).stream( null as any );
            expect( nullSr.toResponse().body ).toBeNull();

            // applyTo rethrows non-TypeError from Headers mutation
            const headerSr = new ServerResponse();
            headerSr.header( 'x-test', '1' );
            const weirdRes = {
                headers : {
                    set : () => { throw new RangeError( 'custom-header-err' ) }
                }
            } as unknown as Response;
            expect(() => headerSr.applyTo( weirdRes )).toThrow( RangeError );
        });
    });

    describe( 'registry', () =>
    {
        it( 'covers exported controller lookup in imported/global modules, locateProviderInScope, class/raw providers, any dep, property deps, and ephemeral onDestroy tracking', async () =>
        {
            // Arrange
            const reg = new ApplicationRegistry();

            class ImportedCtrl {}
            class GlobalCtrl {}

            const impMod: any = {
                moduleClass : class ImpMod {},
                providers   : new Map(),
                controllers : new Map([[ 'ImportedCtrl', ImportedCtrl ]]),
                exports     : new Set([ 'ImportedCtrl' ]),
                imports     : [],
                instances   : new Map()
            };
            const globalMod: any = {
                moduleClass : class GlobalMod {},
                providers   : new Map(),
                controllers : new Map([[ 'GlobalCtrl', GlobalCtrl ]]),
                exports     : new Set([ 'GlobalCtrl' ]),
                imports     : [],
                instances   : new Map()
            };
            const rootMod: any = {
                moduleClass : class RootMod {},
                providers   : new Map(),
                controllers : new Map(),
                exports     : new Set(),
                imports     : [ impMod ],
                instances   : new Map()
            };
            reg.globalModules.add( globalMod );

            // Act / Assert — imported & global controller lookup + locateProviderInScope
            expect( reg.locateProviderInScope( 'ImportedCtrl', rootMod )).toBe( ImportedCtrl );
            expect( reg.locateProviderInScope( 'GlobalCtrl', rootMod )).toBe( GlobalCtrl );
            expect( reg.locateProviderInScope( 'Missing', rootMod )).toBeNull();

            // Nested re-export from global module
            class DeepSvc {}
            const deepMod: any = {
                moduleClass : class DeepMod {},
                providers   : new Map([[ 'DeepSvc', DeepSvc ]]),
                controllers : new Map(),
                exports     : new Set([ 'DeepSvc' ]),
                imports     : [],
                instances   : new Map()
            };
            globalMod.imports.push( deepMod );
            globalMod.exports.add( 'DeepSvc' );
            expect( reg.locateProviderInScope( 'DeepSvc', rootMod )).toBe( DeepSvc );

            // construct with 'any' constructor dep and property dep
            class DepSvc { name = 'dep'; }
            class PropSvc { name = 'prop'; }
            class Consumer
            {
                static __injections__ = {
                    constructorDeps : [ 'any', 'DepSvc' ],
                    propertyDeps    : { propSvc : 'PropSvc' }
                };
                propSvc! : PropSvc;
                constructor( public first: unknown, public dep: DepSvc ) {}
            }
            reg.registerProvider( 'DepSvc', DepSvc );
            reg.registerProvider( 'PropSvc', PropSvc );
            reg.registerProvider( 'Consumer', { class : Consumer });

            const consumer = await reg.resolve( 'Consumer' );
            expect( consumer.first ).toBeUndefined();
            expect( consumer.dep.name ).toBe( 'dep' );
            expect( consumer.propSvc.name ).toBe( 'prop' );

            // Plain object provider (not value/class/factory) and raw primitive provider
            const plainObj = { custom : true };
            reg.registerProvider( 'PlainObj', plainObj );
            expect( await reg.resolve( 'PlainObj' )).toBe( plainObj );

            // Transient with onDestroy tracked inside and outside Context (use async factory so resolveAsync runs)
            class DisposableTransient
            {
                static __injections__ = { scope : Scope.TRANSIENT };
                onDestroy() {}
            }
            reg.registerProvider( 'DisposableTransient', {
                scope   : Scope.TRANSIENT,
                factory : async () => new DisposableTransient()
            });

            const outerInst = await reg.resolve( 'DisposableTransient' );
            expect( outerInst ).toBeInstanceOf( DisposableTransient );

            const reqCtx: any = {};
            await Context.run( reqCtx, async () =>
            {
                const innerInst = await reg.resolve( 'DisposableTransient' );
                expect( innerInst ).toBeInstanceOf( DisposableTransient );
                expect( reqCtx.requestInstances.size ).toBe( 1 );
            });
        });

        it( 'covers sync bailout on property dep, manual instances cache, sync error rejection, inflight request/singleton dedupe, and rollback on onInit error', async () =>
        {
            const reg = new ApplicationRegistry();

            // Manual instance cache hit in tryResolveSync (scopedKey for null module is `token`)
            const manual = { m : 1 };
            ( reg as any ).instances.set( '\0Manual', manual );
            expect( reg.resolveSyncOrBail( 'Manual' )).toBe( ApplicationRegistry.SYNC_BAILOUT );
            // Find exact scopedKey format by resolving a real global value first
            reg.registerProvider( 'GlobalVal', { value : 42 });
            expect( await reg.resolve( 'GlobalVal' )).toBe( 42 );
            const realKey = [ ...( reg as any ).instances.keys() ].find(( k: string ) => k.includes( 'GlobalVal' ));

            if( realKey )
            {
                const manualKey = realKey.replace( 'GlobalVal', 'UnregManual' );
                ( reg as any ).instances.set( manualKey, manual );
                expect( reg.resolveSyncOrBail( 'UnregManual' )).toBe( manual );
            }

            reg.registerProvider( 'ThrowCtor', class
            {
                constructor() { throw new Error( 'sync-ctor-boom' ) }
            });
            await expect( reg.resolve( 'ThrowCtor' )).rejects.toThrow( 'sync-ctor-boom' );

            // Sync bailout via async property dep (factory)
            class SyncPropHolder
            {
                static __injections__ = { propertyDeps : { asyncDep : 'AsyncPropDep' } };
                asyncDep! : unknown;
            }
            reg.registerProvider( 'AsyncPropDep', { factory : () => Promise.resolve( 1 ) });
            reg.registerProvider( 'SyncPropHolder', SyncPropHolder );
            expect( reg.resolveSyncOrBail( 'SyncPropHolder' )).toBe( ApplicationRegistry.SYNC_BAILOUT );

            // Inflight singleton dedupe + rollback when onInit rejects (module)
            const asyncGate = { factory : () => Promise.resolve( 1 ) };
            reg.registerProvider( 'AsyncGate', asyncGate );
            let rejectInit!: ( e: Error ) => void;
            class SlowInitSvc
            {
                static __injections__ = { constructorDeps : [ 'AsyncGate' ] };
                async onInit()
                {
                    await new Promise<void>(( _res, rej ) =>
                    {
                        rejectInit = rej;
                    });
                }
            }
            const mod: any = {
                moduleClass : class InitMod {},
                providers   : new Map<string, any>([[ 'SlowInitSvc', SlowInitSvc ], [ 'AsyncGate', asyncGate ]]),
                controllers : new Map(),
                exports     : new Set(),
                imports     : [],
                instances   : new Map()
            };
            reg.registerProvider( 'SlowInitSvc', SlowInitSvc );

            const p1 = reg.resolve( 'SlowInitSvc', mod );
            const p2 = reg.resolve( 'SlowInitSvc', mod );
            const p3 = reg.resolve( 'SlowInitSvc', mod );
            await new Promise(( r ) => setTimeout( r, 10 ));
            rejectInit!( new Error( 'init-fail' ));
            await expect( p1 ).rejects.toThrow( 'init-fail' );
            await expect( p2 ).rejects.toThrow( 'init-fail' );
            await expect( p3 ).rejects.toThrow( 'init-fail' );
            expect( mod.instances.has( 'SlowInitSvc' )).toBe( false );

            // Global (no module) inflight singleton dedupe
            let resolveGlobalInit!: () => void;
            class GlobalSlowSvc
            {
                static __injections__ = { constructorDeps : [ 'AsyncGate' ] };
                async onInit()
                {
                    await new Promise<void>(( res ) => { resolveGlobalInit = res });
                }
            }
            reg.registerProvider( 'GlobalSlowSvc', GlobalSlowSvc );
            const g1 = reg.resolve( 'GlobalSlowSvc' );
            const g2 = reg.resolve( 'GlobalSlowSvc' );
            await new Promise(( r ) => setTimeout( r, 10 ));
            resolveGlobalInit!();
            expect( await g1 ).toBe( await g2 );

            // Request-scoped inflight dedupe
            let resolveReqInit!: () => void;
            class SlowReqSvc
            {
                static __injections__ = { scope : Scope.REQUEST, constructorDeps : [ 'AsyncGate' ] };
                async onInit()
                {
                    await new Promise<void>(( res ) => { resolveReqInit = res });
                }
            }
            reg.registerProvider( 'SlowReqSvc', SlowReqSvc );
            await Context.run({} as any, async () =>
            {
                const r1 = reg.resolve( 'SlowReqSvc' );
                const r2 = reg.resolve( 'SlowReqSvc' );
                await new Promise(( r ) => setTimeout( r, 10 ));
                resolveReqInit!();
                expect( await r1 ).toBe( await r2 );
            });
        });
    });
});
