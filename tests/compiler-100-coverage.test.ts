import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import {
    getTypeAtLocation,
    isIdentifier,
    isPropertyDeclaration,
    parseSourceText
} from '@webergency-utils/typechecker/ts-compat';
import {
    ModuleKind,
    ModuleResolutionKind,
    ScriptKind,
    ScriptTarget,
    createCompatSession,
    isClassDeclaration,
    isVariableStatement,
    runTransformFactories
} from './helpers/compiler.js';
import {
    isInjectableTypeSymbol,
    resolveInjectArgToken,
    resolvePropertyDeps
} from '../src/compiler/di-resolution.js';
import {
    createRegistry,
    type ProjectRegistry
} from '../src/compiler/registry.js';
import { transformer as analyzeTransformer } from '../src/compiler/endpoint-analyzer.js';
import compilerPlugin from '../src/compiler/plugin.js';
import { SwaggerSpecGenerator } from '../src/compiler/swagger.js';

const tempDirs: string[] = [];

function makeTempFile( files: Record<string, string>, entry: string ): { dir : string, entryPath : string }
{
    const dir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-comp100-' ));
    tempDirs.push( dir );

    for( const [ rel, content ] of Object.entries( files ))
    {
        const full = path.join( dir, rel );
        fs.mkdirSync( path.dirname( full ), { recursive : true });
        fs.writeFileSync( full, content, 'utf8' );
    }

    return { dir, entryPath : path.join( dir, entry ) };
}

afterAll(() =>
{
    for( const dir of tempDirs )
    {
        fs.rmSync( dir, { recursive : true, force : true });
    }
});

const HEADER = `
export declare function Controller( opts?: any ): ClassDecorator;
export declare function Injectable( opts?: any ): ClassDecorator;
export declare function Get( path?: string ): MethodDecorator;
export declare function Post( path?: string ): MethodDecorator;
export declare function Query( name?: string ): ParameterDecorator;
export declare function Body(): ParameterDecorator;
export declare function Inject( token?: any ): any;
export declare function UseGuards( ...guards: any[]): any;
export declare class Response { constructor( body?: any ); }
`;

function withTempProgram<T>(
    files : Record<string, string>,
    entry : string,
    fn    : ( program: any, sf: any, entryPath: string ) => T
): T
{
    const { dir, entryPath } = makeTempFile( files, entry );
    const session = createCompatSession({ cwd : dir });

    try
    {
        const program = session.createProgram({
            rootNames       : [ entryPath ],
            compilerOptions : {
                target                 : ScriptTarget.ES2022,
                module                 : ModuleKind.ESNext,
                moduleResolution       : ModuleResolutionKind.Node10,
                experimentalDecorators : true,
                skipLibCheck           : true
            }
        });

        try
        {
            const sf = program.getSourceFile( entryPath )!;

            return fn( program, sf, entryPath );
        }
        finally
        {
            program.dispose();
        }
    }
    finally
    {
        session.dispose();
    }
}

describe( 'compiler 100% coverage', () =>
{
    describe( 'di-resolution', () =>
    {
        it( 'covers non-class @Inject identifier, typeNode symbol fallback, and computed property keys', () =>
        {
            // Arrange
            const source = `
                const MY_TOKEN = 'abc';
                function Inject( t?: any ): any { return () => {}; }
                function Injectable(): any { return () => {}; }
                @Injectable()
                class Svc {}
                class Holder
                {
                    @Inject( MY_TOKEN ) a: any;
                    @Inject() ['strKey']!: Svc;
                    @Inject() [0]!: Svc;
                    @Inject() [\`tplKey\`]!: Svc;
                }
            `;

            withTempProgram({ 'di-edge.ts' : source }, 'di-edge.ts', ( program, sf ) =>
            {
                const checker = program.checker;
                const varStmt = sf.statements.find(( s: any ) => isVariableStatement( s ));
                const tokenIdent = varStmt.declarationList.declarations[0].name;
                const holderCls = sf.statements.find(( s: any ) => isClassDeclaration( s ) && s.name?.text === 'Holder' );
                const propA = holderCls.members.find(( m: any ) => isPropertyDeclaration( m ) && isIdentifier( m.name ) && m.name.text === 'a' );
                const propStr = holderCls.members.find(( m: any ) => isPropertyDeclaration( m ) && !isIdentifier( m.name ));

                // Act / Assert
                expect( resolveInjectArgToken( tokenIdent, checker )).toBe( 'MY_TOKEN' );
                expect( isInjectableTypeSymbol( propStr.type, { flags : 0, symbol : undefined }, checker )).toBe( false );
                // Pass a TypeReference node directly (propStr.type.typeName) so getSymbolAtLocation finds Svc
                expect( isInjectableTypeSymbol(( propStr.type as any ).typeName ?? propStr.type, { flags : 0 }, checker )).toBe( true );
                const deps = resolvePropertyDeps( holderCls, checker );
                expect( deps.strKey ).toBe( 'Svc' );
                expect( deps['0']).toBe( 'Svc' );
                expect( deps.tplKey ).toBe( 'Svc' );
                expect( getTypeAtLocation( checker, propA )).toBeDefined();
            });
        });
    });

    describe( 'endpoint-analyzer', () =>
    {
        it( 'covers non-scope @Injectable, non-literal @Controller, Response|never return, and controller scope update', () =>
        {
            // Arrange
            const registry: ProjectRegistry = createRegistry();
            const code1 = `${HEADER}
                @Injectable({ other: 1 })
                export class OtherSvc {}

                @Controller( 123 as any )
                export class OddController
                {
                    @Get( '/never' )
                    onlyRes(): Response | never { throw new Error( 'x' ); }
                }
            `;
            const { dir, entryPath } = makeTempFile({ 'odd.ts' : code1 }, 'odd.ts' );
            const session = createCompatSession({ cwd : dir });

            try
            {
                const p1 = session.createProgram({
                    rootNames       : [ entryPath ],
                    compilerOptions : {
                        target                 : ScriptTarget.ES2022,
                        module                 : ModuleKind.ESNext,
                        moduleResolution       : ModuleResolutionKind.Node10,
                        experimentalDecorators : true,
                        skipLibCheck           : true
                    }
                });

                runTransformFactories( p1.getSourceFile( entryPath )!, [ analyzeTransformer( p1, registry ) ]);
                p1.dispose();

                expect( registry.providers.has( 'OtherSvc' )).toBe( true );
                expect( registry.controllers.has( 'OddController' )).toBe( true );

                // Re-run with scope set on same controller path to hit existingCtrl.scope update
                const code2 = `${HEADER}
                    @Controller({ path: '/', scope: 2 })
                    export class OddController
                    {
                        @Get( '/ok' )
                        ok(): string { return 'ok'; }
                    }
                `;
                fs.writeFileSync( entryPath, code2, 'utf8' );
                const p2 = session.createProgram({
                    rootNames       : [ entryPath ],
                    compilerOptions : {
                        target                 : ScriptTarget.ES2022,
                        module                 : ModuleKind.ESNext,
                        moduleResolution       : ModuleResolutionKind.Node10,
                        experimentalDecorators : true,
                        skipLibCheck           : true
                    }
                });
                runTransformFactories( p2.getSourceFile( entryPath )!, [ analyzeTransformer( p2, registry ) ]);
                p2.dispose();

                // Assert
                expect( registry.controllers.get( 'OddController' )?.scope ).toBe( 2 );
            }
            finally
            {
                session.dispose();
            }
        });
    });

    describe( 'plugin insertion & hasVariableDeclaration branches', () =>
    {
        it( 'covers non-tc destructuring before controller and all hasVariableDeclaration syntax forms', () =>
        {
            // Arrange
            const source = [
                'import __withSer from "./d.js";',
                'import * as nsImp from "./ns.js";',
                'import { namedImp } from "./named.js";',
                'import "./side.js";',
                'import { Controller, Get } from "@webergency-utils/server";',
                'const [ firstEl ] = [ 1 ];',
                'const { nested: { inner } } = { nested: { inner: 1 } };',
                'function helperFn() {}',
                'class HelperCls {}',
                'export interface Out { a: string; b: number }',
                '@Controller( "/p" )',
                'export class PluginEdgeController',
                '{',
                '    @Get( "/" )',
                '    index(): Out | string { return Math.random() > 0.5 ? { a: "x", b: 1 } : "s"; }',
                '}',
                'export const refs = [ __withSer, nsImp, namedImp, firstEl, inner, helperFn, HelperCls ];'
            ].join( '\n' );

            const files = {
                'plugin-edge.ts' : source,
                'd.ts'           : 'export default function __withSer() { return 1; }',
                'ns.ts'          : 'export const v = 1;',
                'named.ts'       : 'export const namedImp = 1;',
                'side.ts'        : 'export {};'
            };

            // Act
            withTempProgram( files, 'plugin-edge.ts', ( program, sf ) =>
            {
                const out = runTransformFactories( sf, [ compilerPlugin( program ) ]);

                // Assert
                expect( out ).toBeDefined();
            });
        });

        it( 'covers hasVariableDeclaration for nested binding, namespace import, named import, function, and class', () =>
        {
            // Arrange — declare __withSer via each syntax form in separate tiny programs
            const variants = [
                'const { a: { __withSer } } = { a: { __withSer: 1 } };',
                'import * as __withSer from "./d.js";',
                'import { __withSer } from "./d.js";',
                'function __withSer() {}',
                'class __withSer {}'
            ];

            for( const decl of variants )
            {
                const source = [
                    'import { Controller, Get } from "@webergency-utils/server";',
                    decl,
                    'export interface Out { a: string }',
                    '@Controller( "/p" )',
                    'export class C',
                    '{',
                    '    @Get( "/" )',
                    '    index(): Out | string { return Math.random() > 0.5 ? { a: "x" } : "s"; }',
                    '}',
                    'export const ref = __withSer;'
                ].join( '\n' );

                // Act / Assert
                withTempProgram(
                    { 'v.ts' : source, 'd.ts' : 'export const __withSer = 1;' },
                    'v.ts',
                    ( program, sf ) =>
                    {
                        const out = runTransformFactories( sf, [ compilerPlugin( program ) ]);
                        expect( out ).toBeDefined();
                    }
                );
            }
        });
    });

    describe( 'swagger-generator edge branches', () =>
    {
        it( 'covers missing method lookup, nested guard scopes, $defs, and derefSchema', () =>
        {
            // Arrange
            const source = `${HEADER}
                export interface Tree { value: string; next?: Tree }
                @Controller( '/sw' )
                export class SwController
                {
                    @Get( '/tree' )
                    tree( @Query() q: Tree ): Tree { return q; }
                }
            `;

            withTempProgram({ 'swagger-edge.ts' : source }, 'swagger-edge.ts', ( program, sf ) =>
            {
                const registry = createRegistry();
                runTransformFactories( sf, [ analyzeTransformer( program, registry ) ]);

                const ep = registry.endpoints[0];
                ep.guards = [{ name : 'AuthGuard', resolvers : [[ 'read', 'write' ], 42 ] }];
                registry.endpoints.push({
                    ...ep,
                    methodName : 'doesNotExist',
                    path       : '/sw/missing'
                });

                // Act
                const outDir = fs.mkdtempSync( path.join( os.tmpdir(), 'wb-sw-out-' ));
                tempDirs.push( outDir );
                SwaggerSpecGenerator.generate( registry, program, outDir, { openapiVersion : '3.1' });
                const spec = JSON.parse( fs.readFileSync( path.join( outDir, 'swagger.json' ), 'utf8' ));

                // Assert
                expect( spec.openapi ).toBe( '3.1.0' );
                expect( spec.paths['/sw/tree'].get ).toBeDefined();
                expect( spec.paths['/sw/missing']).toBeUndefined();
            });
        });
    });

    describe( 'parseSourceText sanity', () =>
    {
        it( 'parses empty TS source cleanly', () =>
        {
            const { sourceFile } = parseSourceText( 'empty.ts', '', ScriptTarget.Latest, ScriptKind.TS );
            expect( sourceFile.statements ).toHaveLength( 0 );
        });
    });
});
