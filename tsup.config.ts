import * as fs from 'node:fs';
import * as path from 'node:path';
import { defineConfig } from 'tsup';
import { emitDcts } from './scripts/emit-dcts.mjs';

/**
 * CJS dual-package emit only. ESM + `.d.ts` declarations come from `webergency-tsc`
 * (`npm run build:esm`) so Symbol.for / __injections__ AOT is not stripped; `.d.cts`
 * declarations are derived natively from those `.d.ts` files in `onSuccess` so builds
 * stay compatible across TypeScript 5, 6, and 7.1+ without tsup's TS 5/6-only dts bundler.
 * Do not enable treeshake or minify — both drop host-class AOT assignments.
 */
export default defineConfig({
    entry :
    {
        index                     : 'src/index.ts',
        'compiler/transformer'    : 'src/compiler/transformer.ts',
        'compiler/register'       : 'src/compiler/register.ts',
        'compiler/cli'            : 'src/compiler/cli.ts',
        'compiler/unplugin'       : 'src/compiler/unplugin.ts',
        'compiler/vite'           : 'src/compiler/vite.ts',
        'compiler/rollup'         : 'src/compiler/rollup.ts',
        'compiler/esbuild'        : 'src/compiler/esbuild.ts',
        'compiler/webpack'        : 'src/compiler/webpack.ts',
        'compiler/webpack-loader' : 'src/compiler/webpack-loader.ts'
    },
    format    : [ 'cjs' ],
    dts       : false,
    sourcemap : true,
    clean     : false,
    minify    : false,
    shims     : true,
    splitting : false,
    onSuccess : async () =>
    {
        const patch = '\nif (typeof module !== "undefined" && module.exports && typeof module.exports.default === "function") { module.exports = Object.assign(module.exports.default, module.exports); }\n';

        for( const relPath of [
            'dist/compiler/transformer.cjs',
            'dist/compiler/unplugin.cjs',
            'dist/compiler/vite.cjs',
            'dist/compiler/rollup.cjs',
            'dist/compiler/esbuild.cjs',
            'dist/compiler/webpack.cjs',
            'dist/compiler/webpack-loader.cjs'
        ])
        {
            const cjsFile = path.resolve( relPath );

            if( fs.existsSync( cjsFile ))
            {
                const content = fs.readFileSync( cjsFile, 'utf8' );

                if( !content.includes( 'Object.assign(module.exports.default' ))
                {
                    const smMatch = content.match( /\r?\n\/\/# sourceMappingURL=[^\r\n]*\s*$/ );
                    const updated = smMatch
                        ? content.slice( 0, smMatch.index ) + patch + smMatch[0].trimStart()
                        : content + patch;
                    fs.writeFileSync( cjsFile, updated, 'utf8' );
                }
            }
        }

        emitDcts( 'dist' );
    },
    external : [
        'typescript',
        '@webergency-utils/typechecker',
        /^@webergency-utils\/typechecker\/.*/
    ],
    esbuildPlugins : [
        {
            name : 'externalize-sibling-compiler-entries',
            setup( build )
            {
                build.onResolve({ filter : /^\.\/transformer\.js$/ }, () => ({
                    path     : './transformer.cjs',
                    external : true
                }));
                build.onResolve({ filter : /^\.\/unplugin\.js$/ }, () => ({
                    path     : './unplugin.cjs',
                    external : true
                }));
            }
        }
    ],
    esbuildOptions( options )
    {
        options.packages = 'external';
    }
});
