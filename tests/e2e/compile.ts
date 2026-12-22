import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ts as ts56 } from '@webergency-utils/typechecker/ts-compat';
import { flattenDiagnosticMessage } from '../../src/compiler/compat.js';
import { createBeforeTransformers, readTsPatchPlugins } from '../../src/compiler/emit-transformers.js';
import { resolveRootDir } from '../../src/compiler/root-dir.js';
import {
    DiagnosticCategory,
    emitWithBeforeFactories,
    isTs7,
    withCompatSession
} from '../helpers/compiler.js';

const here = path.dirname( fileURLToPath( import.meta.url ));
export const fixtureRoot = path.join( here, 'fixture' );
export const fixtureDist = path.join( fixtureRoot, 'dist' );

/**
 * Compile the fixture with the same emit pipeline as `webergency-tsc`
 * (typechecker transformer + server AOT plugin).
 */
export function compileFixture(): void
{
    const root = path.resolve( here, '../..' );

    if( !fs.existsSync( path.join( root, 'dist/index.d.ts' )) || !fs.existsSync( path.join( root, 'dist/index.js' )))
    {
        execSync( 'npm run build', { cwd : root, stdio : 'ignore' });
    }

    const tsconfigPath = path.join( fixtureRoot, 'tsconfig.json' );
    const configDir = path.dirname( tsconfigPath );

    withCompatSession(( session ) =>
    {
        const configFile = session.readConfigFile( tsconfigPath );

        if( configFile.error )
        {
            throw new Error( flattenDiagnosticMessage( configFile.error.messageText ?? configFile.error, '\n' ));
        }

        const parsed = session.parseJsonConfigFileContent( configFile.config, configDir, {}, tsconfigPath );

        if( parsed.errors?.length )
        {
            throw new Error( parsed.errors.map(( e: any ) => flattenDiagnosticMessage( e.messageText ?? e, '\n' )).join( '\n' ));
        }

        const options = { ...parsed.options, experimentalDecorators : parsed.options.experimentalDecorators ?? true };
        const inferred = resolveRootDir( options.rootDir, parsed.fileNames, configDir );

        if( inferred )
        {
            options.rootDir = inferred;
        }

        if( fs.existsSync( fixtureDist ))
        {
            fs.rmSync( fixtureDist, { recursive : true, force : true });
        }

        const compatProgram = session.createProgram({
            rootNames       : parsed.fileNames,
            compilerOptions : options,
            host            : isTs7 ? undefined : session.createCompilerHost( options )
        });

        try
        {
            const plugins = readTsPatchPlugins( configFile.config?.compilerOptions );
            const aotDiagnostics: any[] = [];
            const factories = createBeforeTransformers(
                compatProgram,
                { addDiagnostic : ( d ) => { aotDiagnostics.push( d ) } },
                plugins,
                configDir
            );
            const emitResult = emitWithBeforeFactories(
                compatProgram,
                factories,
                isTs7
                    ? {
                        writeFile : ( fileName, text ) =>
                        {
                            fs.mkdirSync( path.dirname( fileName ), { recursive : true });
                            fs.writeFileSync( fileName, text );
                        }
                    }
                    : undefined
            );
            const diagnostics =
            [
                ...compatProgram.getPreEmitDiagnostics(),
                ...emitResult.diagnostics,
                ...aotDiagnostics
            ];

            if( emitResult.emitSkipped || diagnostics.some(( d: any ) => d.category === DiagnosticCategory.Error ))
            {
                const formatHost =
                {
                    getCanonicalFileName : ( f: string ) => f,
                    getCurrentDirectory  : () => ( ts56 ? ts56.sys.getCurrentDirectory() : process.cwd()),
                    getNewLine           : () => ( ts56 ? ts56.sys.newLine : os.EOL )
                };

                throw new Error( session.formatDiagnosticsWithColorAndContext( diagnostics, formatHost ));
            }
        }
        finally
        {
            compatProgram.dispose();
        }
    });
}

export async function loadCompiledApp(): Promise<{ AppModule : any, ParseController : any }>
{
    const stamp = Date.now();
    const appUrl = `${pathToFileURL( path.join( fixtureDist, 'app.module.js' )).href}?t=${stamp}`;
    const parseUrl = `${pathToFileURL( path.join( fixtureDist, 'parse.controller.js' )).href}?t=${stamp}`;
    const app = await import( appUrl );
    const parse = await import( parseUrl );

    return { AppModule : app.AppModule, ParseController : parse.ParseController };
}

export function allocatePort(): Promise<number>
{
    return new Promise(( resolve, reject ) =>
    {
        const server = net.createServer();
        server.listen( 0, '127.0.0.1', () =>
        {
            const addr = server.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            server.close( err =>
            {
                if( err )
                {
                    reject( err );

                    return;
                }

                resolve( port );
            });
        });
        server.on( 'error', reject );
    });
}

export type HttpResult =
    {
        status  : number
        body    : any
        raw     : string
        headers : Headers
    };

export async function httpJson( base: string, pathAndQuery: string, init?: RequestInit ): Promise<HttpResult>
{
    const res = await fetch( `${base}${pathAndQuery}`, init );
    const raw = await res.text();
    let body: any = raw;

    if( raw )
    {
        try
        {
            body = JSON.parse( raw );
        }
        catch
        {
            body = raw;
        }
    }

    return { status : res.status, body, raw, headers : res.headers };
}
