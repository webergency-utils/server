import * as fs from 'fs';
import * as path from 'path';
import compilerPlugin, { transformer, createRegistry } from '../../src/compiler/transformer.js';
import { SwaggerSpecGenerator } from '../../src/compiler/swagger.js';
import { fileURLToPath } from 'url';
import {
    ModuleKind,
    ModuleResolutionKind,
    ScriptTarget,
    emitWithBeforeFactories,
    withCompatProgram
} from '../helpers/compiler.js';

const __dirname = path.dirname( fileURLToPath( import.meta.url ));

/**
 * Compile AOT controllers with the transformer (Symbol.for meta + inlined validators).
 * Returns path to controllers.compiled.js for dynamic import.
 */
export function runAot()
{
    const controllerPath = path.resolve( __dirname, 'controllers.ts' );
    const compiledControllersPath = path.resolve( __dirname, 'controllers.compiled.js' );
    const serverRoot = path.resolve( __dirname, '../../src/index.ts' );

    const registry = createRegistry();

    withCompatProgram([serverRoot, controllerPath], {
        experimentalDecorators : true,
        target                 : ScriptTarget.ES2022,
        module                 : ModuleKind.NodeNext,
        moduleResolution       : ModuleResolutionKind.NodeNext,
        skipLibCheck           : true
    }, ( compatProgram ) =>
    {
        const source = compatProgram.getSourceFile( controllerPath );

        if( !source )
        {
            throw new Error( `Could not find source file: ${controllerPath}` );
        }

        emitWithBeforeFactories(
            compatProgram,
            [compilerPlugin( compatProgram )],
            {
                files     : [controllerPath],
                writeFile : ( _fileName, data ) =>
                {
                    fs.writeFileSync( compiledControllersPath, data );
                }
            }
        );

        const analyzer = transformer( compatProgram, registry )({} as any );
        analyzer( source );

        SwaggerSpecGenerator.generate( registry, compatProgram, __dirname );
    });

    return compiledControllersPath;
}

if( import.meta.url.endsWith( 'build.ts' ))
{
    runAot();
    console.log( 'Build complete' );
}
