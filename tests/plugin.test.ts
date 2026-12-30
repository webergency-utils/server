import { describe, it, expect } from 'vitest';
import {
    DiagnosticCategory,
    ModuleKind,
    ModuleResolutionKind,
    ScriptTarget,
    emitWithBeforeFactories,
    transformAndPrint,
    withCompatProgram
} from './helpers/compiler.js';
import { flattenDiagnosticMessage } from '../src/compiler/compat.js';
import { build as esbuild } from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import compilerPlugin from '../src/compiler/transformer.js';

describe( 'TypeScript Compiler Plugin Transformer', () =>
{
    function compileAndTransform( sourceCode: string, diagnostics?: any[]): string
    {
        const tempFile = path.resolve( './temp_test_controller.ts' );
        fs.writeFileSync( tempFile, sourceCode );

        try
        {
            return withCompatProgram([tempFile], {
                target                 : ScriptTarget.ES2022,
                module                 : ModuleKind.NodeNext,
                moduleResolution       : ModuleResolutionKind.NodeNext,
                skipLibCheck           : true,
                experimentalDecorators : true
            }, ( compatProgram, session ) =>
            {
                const sourceFile = compatProgram.getSourceFile( tempFile );

                if( !sourceFile ) { throw new Error( 'Could not load source file' ) }

                const extras = diagnostics
                    ? { addDiagnostic : ( d: any ) => { diagnostics.push( d ) }}
                    : undefined;

                return transformAndPrint( session, sourceFile, [compilerPlugin( compatProgram, undefined, extras )]);
            });
        }
        finally
        {
            if( fs.existsSync( tempFile ))
            {
                fs.unlinkSync( tempFile );
            }
        }
    }

    /** Transform several files under one program, as a real build does. */
    function compileFiles( files: Record<string, string> ): Record<string, string>
    {
        const written = Object.keys( files ).map( name => path.resolve( `./${name}` ));

        for( const [ index, name ] of Object.keys( files ).entries())
        {
            fs.writeFileSync( written[index], files[name]);
        }

        try
        {
            return withCompatProgram( written, {
                target                 : ScriptTarget.ES2022,
                module                 : ModuleKind.NodeNext,
                moduleResolution       : ModuleResolutionKind.NodeNext,
                skipLibCheck           : true,
                experimentalDecorators : true
            }, ( compatProgram, session ) =>
            {
                const plugin = compilerPlugin( compatProgram );
                const output: Record<string, string> = {};

                for( const [ index, name ] of Object.keys( files ).entries())
                {
                    const sourceFile = compatProgram.getSourceFile( written[index]);

                    if( !sourceFile ) { throw new Error( `Could not load ${name}` ) }
                    output[name] = transformAndPrint( session, sourceFile, [plugin]);
                }

                return output;
            });
        }
        finally
        {
            for( const file of written )
            {
                if( fs.existsSync( file )) { fs.unlinkSync( file ) }
            }
        }
    }

    it( 'should transform a simple controller and attach Symbol AOT metadata', () =>
    {
        const code = `
      import { Controller, Get, Post, Body, Param } from '../decorators.js';

      interface User {
        id: string;
        name: string;
      }

      @Controller('/users')
      export class UserController {
        @Get('/:id')
        getUser(@Param('id') id: string) {
          return { id, name: 'Alice' };
        }

        @Post()
        createUser(@Body('strip') user: User) {
          return user;
        }
      }
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( compiled ).toMatch( /import\s*\{[^}]*\bas\s+__tc_[^}]*\}\s*from\s*["']@webergency-utils\/typechecker\/runtime\/validators["']/ );
        expect( compiled ).toMatch( /import\s*\{[^}]*\bas\s+__tc_[^}]*\}\s*from\s*["']@webergency-utils\/typechecker\/runtime\/parse["']/ );
        expect( compiled ).toMatch( /import\s*\{[^}]*\bas\s+__tc_[^}]*\}\s*from\s*["']@webergency-utils\/typechecker\/runtime\/serialize["']/ );
        expect( compiled ).not.toContain( 'import * as __tcRuntime' );
        expect( compiled ).not.toContain( 'import * as __tcValidators' );
        expect( compiled ).not.toContain( 'import * as __tcParse' );
        expect( compiled ).not.toContain( 'import * as __tcSerialize' );
        expect( compiled ).not.toMatch( /\bconst\s+validators\s*=/ );
        expect( compiled ).not.toContain( '"@webergency-utils/typechecker/runtime"' );
        expect( compiled ).not.toContain( '__WEBERGENCY_TYPECHECKER_VALIDATORS__' );
        expect( compiled ).toContain( 'const __val_' );
        expect( compiled ).toContain( 'const __parse_' );
        expect( compiled ).toContain( 'httpMethod: "GET"' );
        expect( compiled ).toContain( 'path: "/users/:id"' );
        expect( compiled ).toContain( 'httpMethod: "POST"' );
        expect( compiled ).toContain( 'path: "/users"' );
        expect( compiled ).toMatch( /parser:\s*__parse_[0-9a-f]+_strip_string/ );
        expect( compiled ).toMatch( /parser:\s*__parse_[0-9a-f]+_strip_json/ );
        expect( compiled ).toMatch( /parserQuery:\s*__parse_[0-9a-f]+_strip_query/ );
        expect( compiled ).toContain( 'kind: "controller"' );
        expect( compiled ).not.toContain( 'MetadataStore' );

        const paramBlock = compiled.match( /source:\s*"Param"[\s\S]{0,200}?parser:\s*(__parse_[0-9a-f]+_[a-z]+_[a-z]+)/ );
        expect( paramBlock?.[1]).toMatch( /_string$/ );
        const paramFn = compiled.match( new RegExp( `const ${paramBlock![1]} = ([\\s\\S]*?);\\n` ));
        expect( paramFn?.[1]).not.toContain( 'parseQueryString' );
    });

    it( 'should transform CORS decorators at class and method level', () =>
    {
        const code = `
      import { Controller, Get, Post, Cors } from '../decorators.js';

      @Cors({ origin: 'http://localhost', credentials: true })
      @Controller('/api')
      export class ApiController {
        @Get('/public')
        @Cors()
        getPublic() {
          return { ok: true };
        }

        @Post('/restricted')
        @Cors({ origin: (o) => o === 'http://trusted', allowedHeaders: ['Content-Type', 'X-Custom-*'] })
        getRestricted() {
          return { ok: true };
        }
      }
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'cors: {}' );
        expect( compiled ).toContain( 'origin: (o) => o === \'http://trusted\'' );
        expect( compiled ).toContain( 'allowedHeaders: [\'Content-Type\', \'X-Custom-*\']' );
    });

    it( 'should throw an error if @Head decorated method does not return void or Promise<void>', () =>
    {
        const code = `
      import { Controller, Head } from '../decorators.js';

      @Controller('/test')
      export class TestController {
        @Head('/ping')
        ping(): string {
          return "pong";
        }
      }
    `;

        expect(() => compileAndTransform( code )).toThrow( /must return void or Promise<void>/ );
    });

    it( 'should place Symbol metadata after classes while skipping interfaces and prepended vars', () =>
    {
        const code = `
      import { Controller, Get, Injectable, Inject } from '../decorators.js';

      interface SkipMe { n: number }
      type Alias = string;
      const validators = {};
      const __val_skip = 1;

      @Injectable()
      export class Dep { value = 1 }

      @Controller('/place')
      export class PlaceController {
        constructor(@Inject('Dep') private dep: Dep) {}
        @Get()
        hi() { return this.dep.value }
      }

      const userCode = 1;
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( compiled.indexOf( 'Symbol.for("webergency.server.controller")' ))
            .toBeLessThan( compiled.lastIndexOf( 'userCode' ));
    });

    it( 'should transform SSE, Override/Unuse, and boolean Cors/Security metadata', () =>
    {
        const code = `
      import { Controller, Get, Sse, Cors, Security, Protect, Unuse, OverrideProtect, Use, OverrideUse } from '../decorators.js';

      class G { use() {} }
      class M { use() {} }

      @Cors(true)
      @Security(false)
      @Controller('/edge')
      export class EdgeController {
        @Sse('/stream')
        async *stream(): AsyncIterable<string> { yield 'x' }

        @Get('/g')
        @OverrideProtect(G, true, false, ['a'])
        @Unuse(M)
        @OverrideUse(M)
        guarded() { return 'ok' }
      }
    `;

        const compiled = compileAndTransform( code );
        expect( compiled ).toContain( 'sse: true' );
        expect( compiled ).toContain( 'Symbol.for("webergency.server.controller")' );
    });

    it( 'should throw when @Inject is called with empty parentheses', () =>
    {
        const code = `
      import { Controller, Get, Inject, Injectable } from '../decorators.js';

      @Injectable()
      class Dep {}

      @Controller('/bad')
      export class BadController {
        constructor(@Inject() private dep: Dep) {}
        @Get()
        hi() { return 1 }
      }
    `;

        expect(() => compileAndTransform( code )).toThrow( /must not be called with empty parentheses/ );
    });

    it( 'should resolve bare, typed, property, and non-literal @Inject tokens', () =>
    {
        const code = `
      import { Controller, Get, Inject, Injectable } from '../decorators.js';

      const TOKEN = { key: 'Tok' as const };

      @Injectable()
      export class Dep { value = 1 }

      @Controller('/inject')
      export class InjectController {
        @Inject
        typedProp: Dep;

        @Inject(Dep)
        namedProp: Dep;

        @Inject('Dep')
        stringProp: Dep;

        @Inject(TOKEN.key)
        nonLiteralProp: string;

        constructor(
          @Inject private bare: Dep,
          @Inject(Dep) named: Dep,
          @Inject(TOKEN.key) nonLiteral: string,
          untyped: string
        ) {}

        @Get()
        hi(dep: Dep, @Inject other: Dep, @Inject(Dep) named: Dep, @Inject(TOKEN.key) nl: string) { return dep }
      }
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( compiled ).toContain( 'propertyDeps' );
        expect( compiled ).toContain( 'constructorDeps' );
        expect( compiled ).toContain( 'Dep' );
    });

    it( 'should accept bare Cors/Security identifiers and nullish options', () =>
    {
        const code = `
      import { Controller, Get, Cors, Security } from '../decorators.js';

      class BaseCtrl {}

      @Cors
      @Security
      @Controller('/bare')
      export class BareController extends BaseCtrl {
        @Get('/plain')
        plain() { return 'ok' }

        @Get('/n')
        @Cors(null)
        nullish() { return 'ok' }

        @Get('/u')
        @Cors({ origin: undefined })
        @Security()
        undefOrigin() { return 'ok' }
      }
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'cors: {}' );
        expect( compiled ).toContain( 'security: {}' );
        expect( compiled ).toContain( 'cors: null' );
        expect( compiled ).toContain( 'origin: undefined' );
    });

    it( 'should cover class-level Override/Unuse and guard static args with late guard decl', () =>
    {
        const code = `
      import { Controller, Get, Head, Sse, Protect, OverrideProtect, Use, OverrideUse, Unuse, Intercept, OverrideIntercept } from '../decorators.js';

      class M { use() {} }
      class M2 { use() {} }
      class I { intercept(n: any) { return n() } }

      @Use(M)
      @Controller('/parent')
      export class ParentController {
        @Get()
        root() { return 1 }
      }

      @Unuse(M)
      @Controller('/stripped')
      export class StrippedController extends ParentController {
        @Get('/s')
        stripped() { return 0 }
      }

      @Unuse(M)
      @OverrideUse(M2)
      @OverrideProtect(G, 'role', 7, true, false, ['x', 'y'])
      @OverrideIntercept(I)
      @Unuse
      @Controller('/child')
      export class ChildController extends ParentController {
        g: G;

        @Get('/m')
        @OverrideIntercept(I)
        @Protect(G, 1)
        @Protect()
        mid() { return 2 }

        @Head('/h')
        async headOk(): Promise<void> {}

        @Get('/p')
        async promised(): Promise<{ ok: boolean }> { return { ok: true } }

        @Sse('/any')
        async *anyStream(): AsyncIterable<any> { yield 1 as any }
      }

      class G {
        use(role: string) { return true }
      }
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( compiled ).toContain( 'role' );
        expect( compiled ).toContain( 'returnTypeValidator' );
        expect( compiled ).toContain( 'returnTypeSerializer' );
        expect( compiled ).toContain( 'serializeAny' );
        expect( compiled ).toContain( 'sse: true' );
    });

    it( 'should attach serializer for any and unknown HTTP return types', () =>
    {
        const code = `
      import { Controller, Get } from '../decorators.js';

      @Controller('/opaque')
      export class OpaqueController {
        @Get('/any')
        any(): any { return { free: true } }

        @Get('/unknown')
        unknown(): Promise<unknown> { return Promise.resolve( 1 ) }
      }
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'returnTypeSerializer' );
        expect( compiled ).toContain( 'serializeAny' );
    });

    it( 'should insert Symbol metadata after binding patterns and __val_ vars', () =>
    {
        const code = `
      import { Controller, Get, Sse } from '../decorators.js';

      @Controller('/insert')
      export class InsertController {
        @Get()
        hi() { return 1 }

        @Sse('/sse')
        async *stream(): AsyncIterable<{ data: string }> { yield { data: 'x' } }
      }

      const __val_keep = 1;
      interface AfterIface { n: number }
      type AfterAlias = string;
      const { destructured } = { destructured: 1 };
      const afterCode = 1;
    `;

        const compiled = compileAndTransform( code );
        const symbolAt = compiled.indexOf( 'Symbol.for("webergency.server.controller")' );

        expect( symbolAt ).toBeGreaterThan( -1 );
        expect( symbolAt ).toBeLessThan( compiled.indexOf( 'destructured' ));
        expect( symbolAt ).toBeLessThan( compiled.indexOf( 'afterCode' ));
        expect( compiled ).toContain( 'sse: true' );
    });

    it( 'should emit server prepends after earlier hoisted __val_ declarations to avoid TDZ errors', () =>
    {
        const code = `
      import { Controller, Get } from '../decorators.js';
      const __val_early_leaf = () => true;

      @Controller('/tdz')
      export class TdzController {
        @Get()
        ping(): { ok: boolean } { return { ok: true } }
      }
    `;

        const compiled = compileAndTransform( code );
        const earlyAt = compiled.indexOf( 'const __val_early_leaf =' );
        const serverValAt = compiled.indexOf( 'returnTypeValidator: ' );

        expect( earlyAt ).toBeGreaterThan( -1 );
        expect( serverValAt ).toBeGreaterThan( earlyAt );

        const match = compiled.match( /const (__val_[0-9a-f]+) =/ );
        expect( match ).not.toBeNull();
        expect( compiled.indexOf( match![0])).toBeGreaterThan( earlyAt );
    });

    it( 'should hash a shared type once per program and keep unrelated validators out of a file', () =>
    {
        const shared = `
      export interface Shared { id: string; count: number }
    `;
        const first = `
      import { Controller, Post, Body } from '../decorators.js';
      import type { Shared } from './temp_shared_types.js';

      interface OnlyHere { nickname: string }

      @Controller('/first')
      export class FirstController {
        @Post('/shared')
        shared(@Body() body: Shared) { return body }

        @Post('/local')
        local(@Body() body: OnlyHere) { return body }
      }
    `;
        const second = `
      import { Controller, Post, Body } from '../decorators.js';
      import type { Shared } from './temp_shared_types.js';

      @Controller('/second')
      export class SecondController {
        @Post('/shared')
        shared(@Body() body: Shared) { return body }
      }
    `;

        const output = compileFiles({
            'temp_shared_types.ts'      : shared,
            'temp_first_controller.ts'  : first,
            'temp_second_controller.ts' : second
        });

        const declared = ( code: string ) => new Set(( code.match( /const (__val_[0-9a-f]+) =/g ) || []).map( m => m.slice( 6, -2 )));
        const declaredParsers = ( code: string ) => new Set(( code.match( /const (__parse_[0-9a-f]+_[a-z]+_[a-z]+) =/g ) || []).map( m => m.slice( 6, -2 )));
        const firstVals = declared( output['temp_first_controller.ts']);
        const secondVals = declared( output['temp_second_controller.ts']);
        const firstParsers = declaredParsers( output['temp_first_controller.ts']);
        const secondParsers = declaredParsers( output['temp_second_controller.ts']);

        // The shared type resolves to the same hash in both files...
        expect([ ...secondVals ].some( hash => firstVals.has( hash ))).toBe( true );
        expect([ ...secondParsers ].some( hash => firstParsers.has( hash ))).toBe( true );
        // ...while the type only one controller uses stays out of the other file.
        expect( output['temp_first_controller.ts']).toContain( 'nickname' );
        expect( output['temp_second_controller.ts']).not.toContain( 'nickname' );
        expect( secondVals.size ).toBeLessThan( firstVals.size );
        expect( secondParsers.size ).toBeLessThan( firstParsers.size );
        expect( output['temp_first_controller.ts']).toContain( 'parser: __parse_' );
        expect( output['temp_first_controller.ts']).toContain( 'returnTypeSerializer: __ser_' );    
    });

    it( 'should report an unresolved @Protect argument instead of dropping the guard', () =>
    {
        const code = `
      import { Controller, Get, Protect } from '../decorators.js';

      const NotAGuard = { use() {} };

      @Controller('/typo')
      export class TypoController {
        @Get()
        @Protect(NotAGuard)
        hi() { return 1 }
      }
    `;

        expect(() => compileAndTransform( code )).toThrow( /must reference a class declaration/ );
    });

    it( 'should resolve an imported guard class through its import alias', () =>
    {
        const output = compileFiles({
            'temp_imported_guard.ts' : `
        import { Injectable } from '../decorators.js';

        @Injectable()
        export class IAMGuard {
          use() { return true }
        }
      `,
            'temp_imported_guard_controller.ts' : `
        import { Controller, Get, Protect } from '../decorators.js';
        import { IAMGuard } from './temp_imported_guard.js';

        @Controller('/secured')
        export class SecuredController {
          @Get()
          @Protect(IAMGuard)
          hi() { return 1 }
        }
      `
        });

        expect( output['temp_imported_guard_controller.ts']).toMatch( /guards\s*:\s*\[[\s\S]*IAMGuard/ );
        expect( output['temp_imported_guard_controller.ts']).not.toContain( 'could not be resolved' );
    });

    it( 'should report an unresolved @Use argument', () =>
    {
        const code = `
      import { Controller, Get, Use } from '../decorators.js';

      const notAMiddleware = () => {};

      @Use(notAMiddleware)
      @Controller('/typo-use')
      export class TypoUseController {
        @Get()
        hi() { return 1 }
      }
    `;

        expect(() => compileAndTransform( code )).toThrow( /"@Use" must reference a class declaration/ );
    });

    it( 'should hand problems to a host that accepts diagnostics rather than throwing', () =>
    {
        const code = `
      import { Controller, Get, Head, Inject, Injectable } from '../decorators.js';

      @Injectable()
      class Dep {}

      @Controller('/diag')
      export class DiagController {
        constructor(@Inject() private dep: Dep) {}

        @Get()
        hi() { return 1 }

        @Head('/h')
        head() { return 'not void' }
      }
    `;
        const diagnostics: any[] = [];

        const compiled = compileAndTransform( code, diagnostics );

        expect( compiled ).toContain( 'Symbol.for("webergency.server.controller")' );
        expect( diagnostics ).toHaveLength( 2 );
        expect( diagnostics.every( d => d.category === DiagnosticCategory.Error )).toBe( true );
        expect( diagnostics.every( d => d.source === 'webergency' )).toBe( true );
        expect( diagnostics.map( d => d.code )).toEqual([ 90001, 90003 ]);
        expect( diagnostics[0].file?.fileName ).toContain( 'temp_test_controller.ts' );
        expect( flattenDiagnosticMessage( diagnostics[1].messageText, '\n' ))
            .toMatch( /must return void or Promise<void>/ );
    });

    it( 'should resolve constructor and property injection tokens for default-imported services', () =>
    {
        const output = compileFiles({
            'temp_default_svc.ts' : `
        import { Injectable } from '../decorators.js';

        @Injectable()
        export default class MyDefaultService {
          getValue() { return 42; }
        }
      `,
            'temp_default_consumer.ts' : `
        import { Controller, Injectable, Inject } from '../decorators.js';
        import MyDefaultService from './temp_default_svc.js';

        @Controller('/default-test')
        export class DefaultTestController {
          @Inject
          propSvc!: MyDefaultService;

          constructor( public ctorSvc: MyDefaultService ) {}
        }
      `
        });

        expect( output['temp_default_consumer.ts']).toContain( 'constructorDeps: ["MyDefaultService"]' );
        expect( output['temp_default_consumer.ts']).toContain( 'propertyDeps: {\n            propSvc: "MyDefaultService"\n        }' );
        expect( output['temp_default_consumer.ts']).not.toContain( '"default"' );
    });

    it( 'should emit guard-class AOT and parsers on a guard-only file', () =>
    {
        const code = `
      import { Injectable, Header, Guard } from '../decorators.js';

      @Injectable()
      export class ApiKeyGuard implements Guard {
        use(@Header('x-api-key') apiKey?: string) {
          if (!apiKey) { throw new Error('no key') }
        }
      }
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'Symbol.for("webergency.server.guard")' );
        expect( compiled ).toContain( 'Symbol.for("webergency.server.injectable")' );
        expect( compiled ).toContain( 'source: "Header"' );
        expect( compiled ).toContain( 'name: "x-api-key"' );
        expect( compiled ).toContain( 'const __parse_' );
        expect( compiled ).toMatch( /import\s*\{[^}]*\bas\s+__tc_[^}]*\}\s*from\s*["']@webergency-utils\/typechecker\/runtime\/parse["']/ );
        expect( compiled ).not.toContain( 'import * as __tcRuntime' );
    });

    it( 'should emit module graph as identifier refs and injectable scope', () =>
    {
        const code = `
      import { Module, Global, Controller, Get, Injectable, Scope } from '../decorators.js';

      @Injectable({ scope: Scope.REQUEST })
      export class ReqSvc { value = 1 }

      @Controller('/mod')
      export class ModCtrl {
        @Get()
        hi() { return 1 }
      }

      @Global()
      @Module({ controllers: [ModCtrl], providers: [ReqSvc] })
      export class AppModule {}
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'Symbol.for("webergency.server.module")' );
        expect( compiled ).toContain( 'controllers: [ModCtrl]' );
        expect( compiled ).toContain( 'providers: [ReqSvc]' );
        expect( compiled ).toContain( 'global: true' );
        expect( compiled ).not.toContain( '__moduleMetadata__' );
        expect( compiled ).toMatch( /kind:\s*"provider"[\s\S]*scope:\s*2/ );
    });

    it( 'should emit @Reviver on controller / endpoint and Module.reviver', () =>
    {
        const code = `
      import { Module, Controller, Get, Post, Reviver } from '../decorators.js';

      export const isoDates = ( key, value ) => value;

      @Reviver(isoDates)
      @Controller('/inv')
      export class InvCtrl {
        @Get()
        list() { return [] }

        @Reviver(null)
        @Post('/raw')
        raw() { return 1 }
      }

      @Module({ controllers: [InvCtrl], reviver: isoDates })
      export class InvModule {}
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'reviver: isoDates' );
        expect( compiled ).toContain( 'reviver: null' );
        expect( compiled ).toContain( 'Symbol.for("webergency.server.module")' );
    });

    it( 'should throw when @Reviver is bare or called with empty parentheses', () =>
    {
        const bare = `
      import { Controller, Get, Reviver } from '../decorators.js';

      @Reviver
      @Controller('/bad')
      export class BareReviverCtrl {
        @Get()
        hi() { return 1 }
      }
    `;
        const empty = `
      import { Controller, Get, Reviver } from '../decorators.js';

      @Reviver()
      @Controller('/bad')
      export class EmptyReviverCtrl {
        @Get()
        hi() { return 1 }
      }
    `;

        expect(() => compileAndTransform( bare )).toThrow( /@Reviver" requires a reviver function or null/ );
        expect(() => compileAndTransform( empty )).toThrow( /@Reviver" requires a reviver function or null/ );
    });

    it( 'should resolve @Protect against a .d.ts class without param decorators', () =>
    {
        const output = compileFiles({
            'temp_lib_guard.d.ts' : `
        export declare class LibGuard {
          use(apiKey?: string): void;
        }
      `,
            'temp_lib_app.ts' : `
        import { Controller, Get, Protect } from '../decorators.js';
        import { LibGuard } from './temp_lib_guard.js';

        @Controller('/lib')
        export class LibAppController {
          @Get()
          @Protect(LibGuard)
          hi() { return 1 }
        }
      `
        });

        expect( output['temp_lib_app.ts']).toMatch( /guards\s*:\s*\[[\s\S]*LibGuard/ );
        expect( output['temp_lib_app.ts']).not.toContain( 'could not be resolved' );
        expect( output['temp_lib_app.ts']).not.toContain( 'source: "Header"' );
    });

    /** Full JS emit — import aliases must appear in Symbol.for module metadata, not bare names. */
    function emitFiles( files: Record<string, string>, extraOptions: Record<string, any> = {}): Record<string, string>
    {
        const names = Object.keys( files );
        const written = names.map( name => path.resolve( `./${name}` ));
        const outDir = path.resolve( './temp_emit_out' );

        for( const [ index, name ] of names.entries())
        {
            fs.writeFileSync( written[index], files[name]);
        }

        try
        {
            const options: Record<string, any> =
            {
                target                 : ScriptTarget.ES2022,
                module                 : ModuleKind.CommonJS,
                moduleResolution       : ModuleResolutionKind.Node10,
                skipLibCheck           : true,
                experimentalDecorators : true,
                outDir,
                ...extraOptions
            };
            const outputs: Record<string, string> = {};

            withCompatProgram( written, options, ( compatProgram ) =>
            {
                emitWithBeforeFactories(
                    compatProgram,
                    [compilerPlugin( compatProgram )],
                    {
                        writeFile : ( fileName, data ) =>
                        {
                            outputs[path.basename( fileName )] = data;
                        }
                    }
                );
            });

            return outputs;
        }
        finally
        {
            for( const file of written )
            {
                if( fs.existsSync( file )) { fs.unlinkSync( file ) }
            }

            if( fs.existsSync( outDir ))
            {
                for( const entry of fs.readdirSync( outDir ))
                {
                    fs.unlinkSync( path.join( outDir, entry ));
                }
                fs.rmdirSync( outDir );
            }
        }
    }

    it( 'should emit imported module graph refs with import aliases under full JS emit', () =>
    {
        const output = emitFiles({
            'temp_mail.controller.ts' : `
        import { Controller, Get } from '../decorators.js';

        @Controller('/mail')
        export class MailController {
          @Get()
          hi() { return 1 }
        }
      `,
            'temp_app.module.ts' : `
        import { Module } from '../decorators.js';
        import { MailController } from './temp_mail.controller.js';

        @Module({ controllers: [MailController] })
        export class AppModule {}
      `
        });

        const appJs = output['temp_app.module.js'];

        expect( appJs ).toBeDefined();
        expect( appJs ).toMatch( /controllers:\s*\[[\s\S]*temp_mail_controller_js_1\.MailController[\s\S]*\]/ );
        expect( appJs ).not.toMatch( /controllers:\s*\[\s*MailController\s*\]/ );
    });

    it( 'should not leak source JSDoc into generated AOT serializers or parsers', () =>
    {
        const output = emitFiles({
            'temp_comment.controller.ts' : `
        import { Controller, Post, Query, Inject, Public } from '../decorators.js';

        class Model {}
        class PollerManager {}

        @Controller('/webhooks')
        export class WebhookController {
            constructor(
                @Inject private readonly model: Model,
                @Inject private readonly pollerManager: PollerManager
            ) {}

            /**
             * POST /webhooks/graph/mail
             *
             * Handles two distinct flows on the same endpoint:
             *
             * 1. **Subscription validation** – Microsoft Graph sends a POST with a
             *    \`validationToken\` query parameter. We must echo it back as \`text/plain\`
             *    within 10 seconds for the subscription to be activated.
             *
             * 2. **Change notifications** – Once validated, Graph POSTs a JSON payload
             *    with an array of change notifications.
             */
            @Post('/mail')
            @Public
            async handleMailNotification(
                @Query('validationToken') validationToken?: string
            ) {
                return this.model;
            }
        }
      `
        });

        const js = output['temp_comment.controller.js'];

        expect( js ).toBeDefined();
        expect( js ).toContain( 'httpMethod: "POST"' );
        expect( js ).toContain( 'handleMailNotification' );

        const generated = collectGeneratedLocals( js );

        expect( generated ).not.toContain( 'POST /webhooks/graph/mail' );
        expect( generated ).not.toContain( 'text/plain' );
        expect( generated ).not.toContain( 'Change notifications' );
        expect( generated ).not.toContain( 'Subscription validation' );
    });

    it( 'should not let a line comment comment-out generated serializer statements', () =>
    {
        const output = emitFiles({
            'temp_line_comment.controller.ts' : `
        import { Controller, Post, Public } from '../decorators.js';

        @Controller('/hooks')
        export class LineCommentController {
            constructor() {}
            // LEAKED_LINE_COMMENT
            @Post('/mail')
            @Public
            handle() { return { ok: true as const } }
        }
      `
        });

        const js = output['temp_line_comment.controller.js'];

        expect( js ).toBeDefined();
        expect( collectGeneratedLocals( js )).not.toContain( 'LEAKED_LINE_COMMENT' );
        expect(() => new Function( 'exports', 'require', 'module', js )).not.toThrow();
    });

    it( 'should transform a standalone Guard class file even without @Injectable()', () =>
    {
        const code = `
      import { Guard, Header } from '../decorators.js';

      export class StandaloneAuthGuard implements Guard {
        async use(@Header('authorization') auth: string) {
          if (!auth) throw new Error('Unauthorized');
        }
      }
    `;

        const compiled = compileAndTransform( code );

        expect( compiled ).toContain( 'Symbol.for("webergency.server.guard")' );
        expect( compiled ).toContain( 'Symbol.for("webergency.server.injectable")' );
        expect( compiled ).toContain( 'kind: "guard"' );
        expect( compiled ).toContain( 'isAsync: true' );
        expect( compiled ).toContain( 'source: "Header"' );
    });

    it( 'should merge method-level @Security, @Cors, and @File with class-level options and rewrite nested paths with undefined', () =>
    {
        // Arrange
        const code = `
      import { Controller, Get, Post, Security, Cors, File, Reviver, ResponseMode } from '../decorators.js';

      export const baseReviver = ( k, v ) => v;

      @Security({ frameguard: 'deny', timeout: 5000, hsts: { maxAge: 63072000, preload: true }, csp: { 'default-src': ["'self'"], 'img-src': ['https://cdn.example'] } })
      @Cors({ origin: 'https://app.example', credentials: true, exposedHeaders: ['X-Total'] })
      @File({ dest: '/uploads', maxFileSize: '10mb', fields: { avatar: { dest: '/avatars', maxFileSize: '2mb' } } })
      @Reviver(baseReviver)
      @ResponseMode('strict')
      @Controller('/merged')
      export class BaseMergedCtrl {}

      @Controller('/child')
      export class ChildMergedCtrl extends BaseMergedCtrl {
        @Security({ maxBodySize: '512mb', timeout: undefined, hsts: { preload: undefined }, csp: { 'img-src': undefined } })
        @Cors({ origin: 'https://override.example', exposedHeaders: undefined })
        @File({ fields: { avatar: { dest: undefined } } })
        @Post('/upload')
        upload() { return { ok: true } }

        @Security()
        @Cors(false)
        @File()
        @Reviver(null)
        @ResponseMode('relaxed')
        @Get('/reset')
        reset(): { a: number } { return { a: 1 } }
      }
    `;

        // Act
        const compiled = compileAndTransform( code );

        // Assert — upload endpoint merges class security and rewrites timeout, hsts.preload, and csp['img-src'] to undefined
        expect( compiled ).toMatch( /methodName:\s*"upload"[\s\S]*security:\s*\{\s*frameguard:\s*"deny",\s*timeout:\s*undefined,\s*hsts:\s*\{\s*maxAge:\s*63072000,\s*preload:\s*undefined\s*\},\s*csp:\s*\{\s*"default-src":\s*\[\s*"'self'"\s*\],\s*"img-src":\s*undefined\s*\},\s*maxBodySize:\s*"512mb"\s*\}/ );
        // Assert — upload endpoint merges class cors and rewrites exposedHeaders to undefined
        expect( compiled ).toMatch( /methodName:\s*"upload"[\s\S]*cors:\s*\{\s*origin:\s*"https:\/\/override\.example",\s*credentials:\s*true,\s*exposedHeaders:\s*undefined\s*\}/ );
        // Assert — upload endpoint merges class files and rewrites fields.avatar.dest to undefined while keeping maxFileSize: '2mb'
        expect( compiled ).toMatch( /methodName:\s*"upload"[\s\S]*files:\s*\{\s*dest:\s*"\/uploads",\s*maxFileSize:\s*"10mb",\s*fields:\s*\{\s*avatar:\s*\{\s*dest:\s*undefined,\s*maxFileSize:\s*"2mb"\s*\}\s*\}\s*\}/ );
        // Assert — reset endpoint sets returnTypeMode to 'relaxed', disables cors (false), resets security to {}, resets files to {}, and opts out of reviver (null)
        expect( compiled ).toMatch( /methodName:\s*"reset"[\s\S]*returnTypeMode:\s*"relaxed"[\s\S]*cors:\s*false[\s\S]*security:\s*\{\}[\s\S]*files:\s*\{\}[\s\S]*reviver:\s*null/ );
    });

    it( 'should emit CJS-safe namespace + destructured locals and keep Symbol.for metadata after the class', () =>
    {
        const tempFile = path.resolve( './temp_test_cjs_controller.cts' );
        fs.writeFileSync( tempFile, `
            import { Controller, Get, Param } from './src/index.js';

            @Controller('/cjs')
            export class CjsController
            {
                @Get('/:id')
                getOne( @Param('id') id: string ): { id : string }
                {
                    return { id };
                }
            }
        ` );

        try
        {
            const compiled = withCompatProgram([tempFile], {
                target                 : ScriptTarget.ES2022,
                module                 : ModuleKind.CommonJS,
                moduleResolution       : ModuleResolutionKind.Node10,
                skipLibCheck           : true,
                experimentalDecorators : true
            }, ( compatProgram, session ) =>
            {
                const sourceFile = compatProgram.getSourceFile( tempFile );

                if( !sourceFile ) { throw new Error( 'Could not load source file' ) }

                return transformAndPrint( session, sourceFile, [ compilerPlugin( compatProgram ) ]);
            });

            expect( compiled ).toMatch( /import \* as __tcMod_[a-zA-Z0-9_]+ from ["']@webergency-utils\/typechecker\/runtime\/validators["']/ );
            expect( compiled ).toMatch( /const\s*\{[^}]*:\s*__tc_[^}]*\}\s*=\s*__tcMod_/ );
            expect( compiled ).not.toContain( 'import * as __tcRuntime' );
            expect( compiled ).not.toMatch( /\bconst\s+validators\s*=/ );

            const classIdx = compiled.indexOf( 'export class CjsController' );
            const metaIdx = compiled.indexOf( 'CjsController[Symbol.for("webergency.server.controller")]' );
            expect( classIdx ).toBeGreaterThanOrEqual( 0 );
            expect( metaIdx ).toBeGreaterThan( classIdx );
        }
        finally
        {
            if( fs.existsSync( tempFile )) { fs.unlinkSync( tempFile ) }
        }
    });

    it( 'should allow esbuild to tree-shake unused validators out of a compiled controller bundle', async () =>
    {
        const code = `
            import { Controller, Post, Body } from './src/index.js';

            export interface SimpleDto
            {
                name : string
            }

            @Controller('/shake')
            export class ShakeController
            {
                @Post()
                create( @Body('strip') dto: SimpleDto ): SimpleDto
                {
                    return { name : dto.name };
                }
            }
        `;

        const compiled = compileAndTransform( code );
        const tmpDir = fs.mkdtempSync( path.join( os.tmpdir(), 'webergency-treeshake-' ));
        const entryFile = path.join( tmpDir, 'entry.ts' );

        try
        {
            const decStub = path.resolve( './src/index.ts' );
            const rewritten = compiled.replace( "'./src/index.js'", JSON.stringify( decStub ));
            fs.writeFileSync( entryFile, rewritten );

            const result = await esbuild({
                entryPoints : [ entryFile ],
                bundle      : true,
                write       : false,
                format      : 'esm',
                platform    : 'node',
                treeShaking : true,
                minify      : false,
                external    : [ decStub ],
                nodePaths   : [ path.resolve( 'node_modules' )],
                tsconfigRaw : { compilerOptions : { experimentalDecorators : true } },
                logLevel    : 'silent'
            });

            const bundled = result.outputFiles[0].text;

            // Used validator is retained
            expect( bundled ).toContain( 'vString' );

            // Unused validator exports & barrel object are shaken out
            expect( bundled ).not.toContain( 'function vBigInt' );
            expect( bundled ).not.toContain( 'function vRegExp' );
            expect( bundled ).not.toContain( 'function vMap' );
            expect( bundled ).not.toContain( 'function vSet' );
            expect( bundled ).not.toContain( 'function vUrlInstance' );
            expect( bundled ).not.toContain( 'function vUniqueItems' );
            expect( bundled ).not.toMatch( /\bvar\s+validators\s*=/ );
        }
        finally
        {
            fs.rmSync( tmpDir, { recursive : true, force : true });
        }
    });
});

function collectGeneratedLocals( js: string ): string
{
    const chunks: string[] = [];
    const prefixes = [ 'const __val_', 'const __parse_', 'const __ser_' ];

    for( const prefix of prefixes )
    {
        let from = 0;

        while( true )
        {
            const start = js.indexOf( prefix, from );

            if( start < 0 ){ break }

            const ends =
                [
                    js.indexOf( '\nconst ', start + 1 ),
                    js.indexOf( '\nlet ', start + 1 ),
                    js.indexOf( '\nclass ', start + 1 ),
                    js.indexOf( '\nexports.', start + 1 )
                ].filter( i => i > start );
            const end = ends.length ? Math.min( ...ends ) : js.length;

            chunks.push( js.slice( start, end ));
            from = end;
        }
    }

    return chunks.join( '\n' );
}
