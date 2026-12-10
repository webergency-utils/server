import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { build as esbuild } from 'esbuild';
import compilerPlugin, {
    SwaggerSpecGenerator,
    createRegistry,
    generateManifestCode,
    transformer
} from '../src/compiler/transformer.js';
import type { SwaggerOptions } from '../src/compiler/transformer.js';
import { getProgramFor, installRegisterHooks } from '../src/compiler/register.js';
import { Server } from '../src/server.js';

const ROOT_DIR = path.resolve( path.dirname( new URL( import.meta.url ).pathname ), '..' );

function compileSources(
    files       : Record<string, string>,
    swaggerOpts?: SwaggerOptions,
    withSwagger = false
): { outputs : Record<string, string>, swagger? : Record<string, any> }
{
    const writtenPaths = Object.keys( files ).map( name => path.resolve( ROOT_DIR, name ));

    for( const [ idx, name ] of Object.keys( files ).entries())
    {
        fs.writeFileSync( writtenPaths[idx], files[name]);
    }

    const swaggerDir = withSwagger ? fs.mkdtempSync( path.join( os.tmpdir(), 'wu-hard-swag-' )) : undefined;

    try
    {
        const program = ts.createProgram( writtenPaths, {
            target                 : ts.ScriptTarget.ES2022,
            module                 : ts.ModuleKind.NodeNext,
            moduleResolution       : ts.ModuleResolutionKind.NodeNext,
            skipLibCheck           : true,
            strict                 : true,
            experimentalDecorators : true
        });

        const plugin = compilerPlugin( program );
        const printer = ts.createPrinter();
        const outputs: Record<string, string> = {};

        for( const [ idx, name ] of Object.keys( files ).entries())
        {
            const sf = program.getSourceFile( writtenPaths[idx]);

            if( !sf ){ throw new Error( `Missing source file ${name}` ) }

            const res = ts.transform( sf, [ plugin ]);
            outputs[name] = printer.printFile( res.transformed[0]);
        }

        let swagger: Record<string, any> | undefined;

        if( swaggerDir )
        {
            const registry = createRegistry();
            const analysisPass = transformer( program, registry );

            for( const idx of Object.keys( files ).keys())
            {
                const sf = program.getSourceFile( writtenPaths[idx]);

                if( sf ){ ts.transform( sf, [ analysisPass ]) }
            }

            SwaggerSpecGenerator.generate( registry, program, swaggerDir, swaggerOpts );
            swagger = JSON.parse( fs.readFileSync( path.join( swaggerDir, 'swagger.json' ), 'utf8' ));
        }

        return { outputs, swagger };
    }
    finally
    {
        for( const p of writtenPaths )
        {
            if( fs.existsSync( p )){ fs.unlinkSync( p ) }
        }

        if( swaggerDir && fs.existsSync( swaggerDir ))
        {
            fs.rmSync( swaggerDir, { recursive : true, force : true });
        }
    }
}

describe( 'Compiler Hardening, Register, Swagger & Packaging', () =>
{
    const tempDirs: string[] = [];
    const tempFiles: string[] = [];

    afterEach(() =>
    {
        vi.restoreAllMocks();

        for( const f of tempFiles.splice( 0 ))
        {
            if( fs.existsSync( f )){ fs.unlinkSync( f ) }
        }

        for( const d of tempDirs.splice( 0 ))
        {
            if( fs.existsSync( d )){ fs.rmSync( d, { recursive : true, force : true }) }
        }
    });

    describe( 'Task 1: @Controller options, path normalization, multiple HTTP decorators, and response union branches', () =>
    {
        it( 'should support @Controller({ path, scope }), bare @Controller, normalized paths, and multiple HTTP decorators on one method', () =>
        {
            const fileName = `tmp_hard_ctrl_${Date.now()}.ts`;
            const source = `
                import { Controller, Get, Post, MessagePattern, Scope } from './src/index.js';

                @Controller({ path: '/users/', scope: Scope.REQUEST })
                export class OptionsController
                {
                    @Get('/profile')
                    @Post('/profile/alias')
                    profile()
                    {
                        return { ok: true };
                    }
                }

                @Controller('teams')
                export class RelativeController
                {
                    @Get('members')
                    members()
                    {
                        return [];
                    }
                }

                @Controller
                export class BareController
                {
                    @Get('')
                    root()
                    {
                        return { root: true };
                    }

                    @MessagePattern('math.add')
                    add()
                    {
                        return 2;
                    }
                }
            `;

            const { outputs } = compileSources({ [fileName] : source });
            const out = outputs[fileName];

            // @Controller({ path, scope }) preserves both path and scope: 2 (Scope.REQUEST)
            expect( out ).toContain( 'path: "/users/profile"' );
            expect( out ).toContain( 'path: "/users/profile/alias"' );
            expect( out ).toMatch( /token:\s*"OptionsController",\s*scope:\s*2/ );

            // Multiple HTTP decorators on one method emit both GET and POST endpoints
            expect( out ).toContain( 'httpMethod: "GET"' );
            expect( out ).toContain( 'httpMethod: "POST"' );

            // Path normalization: 'teams' + 'members' -> '/teams/members', '' + '' -> '/'
            expect( out ).toContain( 'path: "/teams/members"' );
            expect( out ).toContain( 'path: "/"' );

            // RPC patterns stay verbatim (no leading slash prepended)
            expect( out ).toContain( 'path: "math.add"' );
        });

        it( 'should skip compiling serializers/validators for Response, ServerResponse, and Buffer branches inside union return types', async () =>
        {
            const prefix = `tmp_hard_union_${Date.now()}`;
            const tsName = `${prefix}.ts`;
            const jsPath = path.resolve( ROOT_DIR, `${prefix}.mjs` );
            tempFiles.push( jsPath );

            const source = `
                import { Controller, Get, Query, ServerResponse } from './src/index.js';

                export interface ItemDto
                {
                    id   : number
                    name : string
                }

                @Controller('/union-res')
                export class UnionResponseController
                {
                    @Get('/mixed')
                    async mixed( @Query('raw') raw?: string ): Promise<ItemDto | ServerResponse>
                    {
                        if( raw === '1' )
                        {
                            return new ServerResponse()
                                .status( 202 )
                                .header( 'X-Custom', 'yes' )
                                .header( 'Content-Type', 'application/json' )
                                .stream( JSON.stringify({ raw: true }));
                        }

                        return { id: 7, name: 'widget' };
                    }

                    @Get('/web-or-buf')
                    async webOrBuf( @Query('kind') kind?: string ): Promise<ItemDto | Response | Buffer>
                    {
                        if( kind === 'res' )
                        {
                            return new Response( 'plain' );
                        }

                        if( kind === 'buf' )
                        {
                            return Buffer.from( 'abc' );
                        }

                        return { id: 8, name: 'gadget' };
                    }

                    @Get('/only-raw')
                    async onlyRaw( @Query('kind') kind?: string ): Promise<Response | ServerResponse | Buffer>
                    {
                        if( kind === 'buf' )
                        {
                            return Buffer.from( 'raw' );
                        }

                        return new Response( 'ok' );
                    }
                }
            `;

            const { outputs } = compileSources({ [tsName] : source });
            const out = outputs[tsName];

            // Must NOT serialize ServerResponse/Response/Buffer internals (e.g. "toResponse", "arrayBuffer", "bodyUsed")
            expect( out ).not.toContain( 'toResponse' );
            expect( out ).not.toContain( 'bodyUsed' );
            expect( out ).not.toContain( 'arrayBuffer' );
            expect( out ).not.toContain( '__withSer(new ServerResponse' );
            expect( out ).not.toContain( '__withSer(new Response' );
            expect( out ).not.toContain( '__withSer(Buffer' );

            // only-raw endpoint must not emit returnTypeSerializer or returnTypeValidator
            const onlyRawBlock = out.match( /methodName:\s*"onlyRaw"[\s\S]*?\n\s*\}/ );
            expect( onlyRawBlock?.[0]).toBeDefined();
            expect( onlyRawBlock?.[0]).not.toContain( 'returnTypeSerializer' );
            expect( onlyRawBlock?.[0]).not.toContain( 'returnTypeValidator' );

            // Execute compiled module end-to-end
            const jsOut = ts.transpileModule( out, {
                compilerOptions : {
                    target                 : ts.ScriptTarget.ES2022,
                    module                 : ts.ModuleKind.ES2022,
                    experimentalDecorators : true
                }
            }).outputText;
            fs.writeFileSync( jsPath, jsOut );

            const mod = await import( pathToFileURL( jsPath ).href );
            const server = new Server({
                port        : 0,
                signals     : false,
                controllers : [ mod.UnionResponseController ]
            });

            const jsonRes = await server.fetch( new Request( 'http://localhost/union-res/mixed' ));
            const rawRes = await server.fetch( new Request( 'http://localhost/union-res/mixed?raw=1' ));

            expect( jsonRes.status ).toBe( 200 );
            expect( await jsonRes.json()).toEqual({ id : 7, name : 'widget' });
            expect( rawRes.status ).toBe( 202 );
            expect( rawRes.headers.get( 'x-custom' )).toBe( 'yes' );
            expect( await rawRes.json()).toEqual({ raw : true });
        });
    });

    describe( 'Task 2: @Headers from:headers parser, @Cookies strip, @Payload mode, and @Protect args', () =>
    {
        it( 'should compile @Headers with from:headers strip parser, @Cookies with strip mode, and @Payload(mode)', () =>
        {
            const fileName = `tmp_hard_meta_${Date.now()}.ts`;
            const source = `
                import { Controller, Post, Get, Headers, Cookies, Payload } from './src/index.js';

                export interface AuthHeaders
                {
                    'x-api-key' : string
                    'x-retry'?  : number
                }

                export interface SessionCookies
                {
                    sid : string
                }

                export interface PayloadDto
                {
                    value : number
                }

                @Controller('/meta')
                export class MetaController
                {
                    @Get('/hdr')
                    hdr( @Headers h: AuthHeaders, @Cookies c: SessionCookies )
                    {
                        return { h, c };
                    }

                    @Post('/p-strip')
                    pStrip( @Payload('strip') dto: PayloadDto )
                    {
                        return dto;
                    }

                    @Post('/p-strict')
                    pStrict( @Payload('strict') dto: PayloadDto )
                    {
                        return dto;
                    }

                    @Post('/p-named')
                    pNamed( @Payload('count', 'strict') count: number )
                    {
                        return { count };
                    }
                }
            `;

            const { outputs } = compileSources({ [fileName] : source });
            const out = outputs[fileName];

            // @Headers emits from:'headers' parser and strip mode
            expect( out ).toMatch( /source:\s*"Headers"[\s\S]{0,200}?parser:\s*__parse_[0-9a-f]+_strip_headers/ );
            expect( out ).toContain( '__tcRuntime.parseHeaders' );

            // @Cookies emits strip mode
            expect( out ).toMatch( /source:\s*"Cookies"[\s\S]{0,160}?mode:\s*"strip"/ );

            // @Payload('strip') & @Payload('strict') treat arg 0 as vMode (whole payload, name: "")
            expect( out ).toMatch( /methodName:\s*"pStrip"[\s\S]{0,400}?name:\s*""[\s\S]{0,200}?parser:\s*__parse_[0-9a-f]+_strip_json[\s\S]{0,200}?mode:\s*"strip"/ );
            expect( out ).toMatch( /methodName:\s*"pStrict"[\s\S]{0,400}?name:\s*""[\s\S]{0,200}?parser:\s*__parse_[0-9a-f]+_strict_json[\s\S]{0,200}?mode:\s*"strict"/ );

            // @Payload('count', 'strict') preserves named extraction + strict mode
            expect( out ).toMatch( /methodName:\s*"pNamed"[\s\S]{0,300}?name:\s*"count"[\s\S]{0,150}?mode:\s*"strict"/ );
        });

        it( 'should preserve negative numbers, objects, null, and enum/identifier args in @Protect(Guard, ...args)', async () =>
        {
            const prefix = `tmp_hard_protect_${Date.now()}`;
            const tsName = `${prefix}.ts`;
            const jsPath = path.resolve( ROOT_DIR, `${prefix}.mjs` );
            tempFiles.push( jsPath );

            const source = `
                import { Controller, Get, Protect, Guard } from './src/index.js';

                export enum Role
                {
                    ADMIN = 'admin',
                    USER  = 'user'
                }

                export const MAX_LEVEL = 99;
                export const capturedArgs: any[] = [];

                export class RichGuard implements Guard
                {
                    use()
                    {
                        capturedArgs.push( Array.from( arguments ));
                    }
                }

                @Controller('/guarded')
                export class GuardedController
                {
                    @Get('/check')
                    @Protect( RichGuard, -42, { scope: 'write', retry: -1 }, null, Role.ADMIN, MAX_LEVEL, [ Role.ADMIN, 'guest' ])
                    check()
                    {
                        return { ok: true };
                    }
                }
            `;

            const { outputs } = compileSources({ [tsName] : source });
            const out = outputs[tsName];

            expect( out ).toContain( '-42' );
            expect( out ).toContain( 'Role.ADMIN' );
            expect( out ).toContain( 'MAX_LEVEL' );
            expect( out ).toContain( 'null' );

            const jsOut = ts.transpileModule( out, {
                compilerOptions : {
                    target                 : ts.ScriptTarget.ES2022,
                    module                 : ts.ModuleKind.ES2022,
                    experimentalDecorators : true
                }
            }).outputText;
            fs.writeFileSync( jsPath, jsOut );

            const mod = await import( pathToFileURL( jsPath ).href );
            const server = new Server({
                port        : 0,
                signals     : false,
                controllers : [ mod.GuardedController ],
                guards      : [ mod.RichGuard ]
            });

            const res = await server.fetch( new Request( 'http://localhost/guarded/check' ));

            expect( res.status ).toBe( 200 );
            expect( mod.capturedArgs ).toEqual([
                [ -42, { scope : 'write', retry : -1 }, null, 'admin', 99, [ 'admin', 'guest' ]]
            ]);
        });
    });

    describe( 'Task 3: Tree-shakeable typechecker@0.12.0 subpaths & validators import collision', () =>
    {
        it( 'should emit targeted /runtime/* subpaths without barrel import and avoid SyntaxError when user imports validators', async () =>
        {
            const prefix = `tmp_hard_collide_${Date.now()}`;
            const tsName = `${prefix}.ts`;
            const jsPath = path.resolve( ROOT_DIR, `${prefix}.mjs` );
            tempFiles.push( jsPath );

            const source = `
                import { validators } from '@webergency-utils/typechecker/runtime/validators';
                import { Controller, Post, Body } from './src/index.js';

                export interface CreateItemDto
                {
                    title : string
                    qty   : number
                }

                @Controller('/collide')
                export class CollideController
                {
                    @Post('/items')
                    create( @Body('strip') dto: CreateItemDto )
                    {
                        return { title: dto.title, qty: dto.qty, hasValidators: typeof validators.string === 'function' };
                    }
                }
            `;

            const { outputs } = compileSources({ [tsName] : source });
            const out = outputs[tsName];

            // Must NOT emit barrel '@webergency-utils/typechecker/runtime' or duplicate `const validators = ...`
            expect( out ).not.toContain( '"@webergency-utils/typechecker/runtime"' );
            expect( out ).not.toContain( "'@webergency-utils/typechecker/runtime'" );
            expect( out ).not.toMatch( /\bconst\s+validators\s*=/ );
            expect( out ).toContain( '@webergency-utils/typechecker/runtime/validators' );
            expect( out ).toContain( '@webergency-utils/typechecker/runtime/parse' );
            expect( out ).toContain( '@webergency-utils/typechecker/runtime/serialize' );

            const jsOut = ts.transpileModule( out, {
                compilerOptions : {
                    target                 : ts.ScriptTarget.ES2022,
                    module                 : ts.ModuleKind.ES2022,
                    experimentalDecorators : true
                }
            }).outputText;
            fs.writeFileSync( jsPath, jsOut );

            // Importing the module must NOT throw SyntaxError: Identifier 'validators' has already been declared
            const mod = await import( pathToFileURL( jsPath ).href );
            const server = new Server({
                port        : 0,
                signals     : false,
                controllers : [ mod.CollideController ]
            });

            const res = await server.fetch( new Request( 'http://localhost/collide/items', {
                method  : 'POST',
                headers : { 'content-type' : 'application/json' },
                body    : JSON.stringify({ title : 'Book', qty : 3, extra : 'stripped' })
            }));

            expect( res.status ).toBe( 200 );
            expect( await res.json()).toEqual({ title : 'Book', qty : 3, hasValidators : true });
        });

        it( 'should emit single targeted subpath in generateManifestCode when only one runtime domain is used', () =>
        {
            const registry = createRegistry();
            registry.parsers.set( 'onlyparse_strip_json', ts.factory.createIdentifier( '(__tcRuntime.parseJson)' ));

            const code = generateManifestCode( registry, new Map(), path.join( ROOT_DIR, '_manifest.js' ));

            expect( code ).toContain( "import * as __tcRuntime from '@webergency-utils/typechecker/runtime/parse';" );
            expect( code ).not.toContain( '@webergency-utils/typechecker/runtime/validators' );
            expect( code ).not.toContain( '@webergency-utils/typechecker/runtime/serialize' );
            expect( code ).not.toContain( "'@webergency-utils/typechecker/runtime'" );
        });
    });

    describe( 'Task 4: register hook under node --import & O(N) statSync startup', () =>
    {
        it( 'should guard installRegisterHooks against double registration', () =>
        {
            const sym = Symbol.for( 'webergency.server.register.hooks' );
            const prev = ( globalThis as any )[sym];
            ( globalThis as any )[sym] = true;

            try
            {
                expect( installRegisterHooks()).toBe( false );
            }
            finally
            {
                if( prev === undefined )
                {
                    delete ( globalThis as any )[sym];
                }
                else
                {
                    ( globalThis as any )[sym] = prev;
                }
            }
        });

        it.skipIf( typeof ( globalThis as any ).Bun !== 'undefined' )( 'should execute a decorated TypeScript controller via node --import with AOT metadata attached', async () =>
        {
            const workDir = fs.mkdtempSync( path.join( ROOT_DIR, '.tmp-reg-import-' ));
            tempDirs.push( workDir );

            // Bundle our edited src/compiler/register.ts inside a temp dir under ROOT_DIR
            // so Node ESM resolves workspace node_modules without touching dist/
            const bundledRegister = path.join( workDir, 'register.mjs' );
            await esbuild({
                entryPoints : [ path.join( ROOT_DIR, 'src/compiler/register.ts' ) ],
                outfile     : bundledRegister,
                bundle      : true,
                format      : 'esm',
                platform    : 'node',
                packages    : 'external'
            });

            fs.writeFileSync( path.join( workDir, 'tsconfig.json' ), JSON.stringify({
                compilerOptions : {
                    target                 : 'ES2022',
                    module                 : 'NodeNext',
                    moduleResolution       : 'NodeNext',
                    experimentalDecorators : true,
                    skipLibCheck           : true
                }
            }));

            const entryFile = path.join( workDir, 'app.ts' );
            const ctrlFile = path.join( workDir, 'hello.controller.ts' );
            fs.writeFileSync( ctrlFile, `
                function Controller( _opts?: any ){ return ( _t: any ) => {} }
                function Get( _p?: string ){ return ( _t: any, _k?: any ) => {} }

                @Controller({ path: '/hi/' })
                export class HelloController
                {
                    @Get('/world')
                    world(): { ok: boolean }
                    {
                        return { ok: true };
                    }
                }
            ` );
            fs.writeFileSync( entryFile, `
                import { HelloController } from './hello.controller.js';
                const meta = ( HelloController as any )[Symbol.for( 'webergency.server.controller' )];
                console.log( JSON.stringify({
                    registered : Boolean(( globalThis as any ).__WEBERGENCY_SERVER_REGISTER__ ),
                    endpoints  : meta?.endpoints?.map(( e: any ) => ({ method : e.httpMethod, path : e.path }))
                }));
            ` );

            const env = { ...process.env };
            delete env.VITEST;
            env.NODE_PATH = path.join( ROOT_DIR, 'node_modules' );

            const stdout = execFileSync(
                process.execPath,
                [ '--import', pathToFileURL( bundledRegister ).href, entryFile ],
                {
                    cwd      : ROOT_DIR,
                    env,
                    encoding : 'utf8'
                }
            ).trim();

            const parsed = JSON.parse( stdout.split( '\n' ).pop()! );
            expect( parsed.registered ).toBe( true );
            expect( parsed.endpoints ).toEqual([ { method : 'GET', path : '/hi/world' } ]);
        });

        it( 'should avoid O(N^2) fs.statSync calls when loading N files on startup while still invalidating on reload', () =>
        {
            const projDir = fs.mkdtempSync( path.join( os.tmpdir(), 'wu-reg-perf-' ));
            tempDirs.push( projDir );

            fs.writeFileSync( path.join( projDir, 'tsconfig.json' ), JSON.stringify({
                compilerOptions : { target : 'ES2022', module : 'ESNext', experimentalDecorators : true }
            }));

            const fileCount = 25;
            const filePaths: string[] = [];

            for( let i = 0; i < fileCount; i++ )
            {
                const fp = path.join( projDir, `mod_${i}.ts` );
                fs.writeFileSync( fp, `export const v${i}: number = ${i};\n` );
                filePaths.push( fp );
            }

            const firstProg = getProgramFor( filePaths[0]);
            const statSpy = vi.spyOn( fs, 'statSync' );

            for( let i = 1; i < fileCount; i++ )
            {
                expect( getProgramFor( filePaths[i])).toBe( firstProg );
            }

            // Linear O(N): each subsequent file checks only tsconfig + itself (~2 stats per file = ~48),
            // nowhere near O(N^2) (24 * 26 = 624+).
            expect( statSpy.mock.calls.length ).toBeLessThan( fileCount * 4 );

            // Touching a sibling file still invalidates when an already-loaded file is re-requested
            const future = new Date( Date.now() + 5_000 );
            fs.utimesSync( filePaths[fileCount - 1], future, future );
            const rebuiltProg = getProgramFor( filePaths[0]);
            expect( rebuiltProg ).not.toBe( firstProg );
        });
    });

    describe( 'Task 5: Swagger / OpenAPI 3.0 & 3.1, RPC/@Seo filtering, info/servers/securitySchemes, @Protect, void -> 204', () =>
    {
        it( 'should filter RPC and @Seo by default, emit OpenAPI 3.0 nullable schemas, security metadata, and 204 for void', () =>
        {
            const fileName = `tmp_hard_swag30_${Date.now()}.ts`;
            const source = `
                import { Controller, Get, Delete, Seo, MessagePattern, Protect, Guard } from './src/index.js';

                export class JwtGuard implements Guard
                {
                    use() {}
                }

                export interface ProfileDto
                {
                    id   : string
                    bio  : string | null
                }

                @Controller('/api')
                export class ApiController
                {
                    @Get('/profile')
                    @Protect( JwtGuard, 'read:profile' )
                    getProfile(): ProfileDto
                    {
                        return { id: '1', bio: null };
                    }

                    @Delete('/profile')
                    @Protect( JwtGuard )
                    async deleteProfile(): Promise<void> {}

                    @Seo
                    @Get('/seo-landing')
                    seoLanding(): void {}

                    @MessagePattern('rpc.ping')
                    rpcPing(): string
                    {
                        return 'pong';
                    }
                }
            `;

            const opts: SwaggerOptions = {
                info : {
                    title       : 'Hardened API',
                    version     : '2.3.4',
                    description : 'Custom OpenAPI description'
                },
                servers : [
                    { url : 'https://api.example.com', description : 'Production' }
                ],
                securitySchemes : {
                    bearerAuth : {
                        type         : 'http',
                        scheme       : 'bearer',
                        bearerFormat : 'JWT'
                    }
                },
                guardSchemes : {
                    JwtGuard : 'bearerAuth'
                }
            };

            const { swagger } = compileSources({ [fileName] : source }, opts, true );

            expect( swagger?.openapi ).toBe( '3.0.0' );
            expect( swagger?.info ).toEqual( opts.info );
            expect( swagger?.servers ).toEqual( opts.servers );
            expect( swagger?.components?.securitySchemes ).toEqual( opts.securitySchemes );

            // RPC and @Seo excluded by default
            expect( swagger?.paths?.['rpc.ping']).toBeUndefined();
            expect( swagger?.paths?.['/api/seo-landing']).toBeUndefined();

            // OpenAPI 3.0 target uses `nullable: true` instead of Draft 2020-12 `anyOf`
            const profileOp = swagger?.paths?.['/api/profile']?.get;
            expect( profileOp?.security ).toEqual([ { bearerAuth : [ 'read:profile' ] } ]);
            const bioSchema = profileOp?.responses?.['200']?.content?.['application/json']?.schema?.properties?.bio;
            expect( bioSchema ).toEqual({ type : 'string', nullable : true });

            // void / Promise<void> produces 204 No Content
            const deleteOp = swagger?.paths?.['/api/profile']?.delete;
            expect( deleteOp?.security ).toEqual([ { bearerAuth : [] } ]);
            expect( deleteOp?.responses?.['204']).toEqual({ description : 'No Content' });
            expect( deleteOp?.responses?.['200']).toBeUndefined();
        });

        it( 'should support OpenAPI 3.1 schema target and opt-in includeRpc', () =>
        {
            const fileName = `tmp_hard_swag31_${Date.now()}.ts`;
            const source = `
                import { Controller, Get, MessagePattern } from './src/index.js';

                export interface NullableDto
                {
                    note : string | null
                }

                @Controller('/v31')
                export class V31Controller
                {
                    @Get('/note')
                    getNote(): NullableDto
                    {
                        return { note: null };
                    }

                    @MessagePattern('rpc.echo')
                    echo(): string
                    {
                        return 'ok';
                    }
                }
            `;

            const { swagger } = compileSources(
                { [fileName] : source },
                { openapiVersion : '3.1', includeRpc : true },
                true
            );

            expect( swagger?.openapi ).toBe( '3.1.0' );
            const noteSchema = swagger?.paths?.['/v31/note']?.get?.responses?.['200']?.content?.['application/json']?.schema;
            expect( noteSchema?.$schema ).toBeUndefined();
            expect( noteSchema?.properties?.note?.anyOf ).toEqual( expect.arrayContaining([
                { type : 'null' },
                { type : 'string' }
            ]));
            expect( swagger?.paths?.['/v31rpc.echo']?.rpc ).toBeDefined();
        });
    });

    describe( 'Task 6: Packaging & tsconfig hygiene', () =>
    {
        it( 'should configure optional typescript peer dep, safe scripts, sourcemaps, and clean ts config', () =>
        {
            const pkg = JSON.parse( fs.readFileSync( path.join( ROOT_DIR, 'package.json' ), 'utf8' ));
            const tsconfig = JSON.parse( fs.readFileSync( path.join( ROOT_DIR, 'tsconfig.json' ), 'utf8' ));
            const tsconfigBuild = JSON.parse( fs.readFileSync( path.join( ROOT_DIR, 'tsconfig.build.json' ), 'utf8' ));
            const tsHelper = fs.readFileSync( path.join( ROOT_DIR, 'src/compiler/ts.ts' ), 'utf8' );

            expect( pkg.peerDependenciesMeta?.typescript?.optional ).toBe( true );
            expect( pkg.scripts.typecheck ).toBe( 'tsc -p tsconfig.build.json --noEmit' );
            expect( pkg.scripts.version ).toBe( 'npm run build' );
            expect( pkg.scripts['coverage:runtime:node']).toContain( '--include=dist/**' );
            expect( pkg.files ).not.toContain( '!dist/**/*.map' );
            expect( tsconfig.compilerOptions?.paths?.typescript ).toBeUndefined();
            expect( tsconfigBuild.exclude ).toContain( 'src/compiler/ts.ts' );
            expect( tsHelper ).not.toContain( '@typescript/typescript6' );
        });
    });
});
