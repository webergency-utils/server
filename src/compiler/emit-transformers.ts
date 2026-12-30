import * as path from 'path';
import { createRequire } from 'node:module';
import typecheckerTransformer from '@webergency-utils/typechecker/transformer';
import compilerPlugin from './transformer.js';
import type { PluginExtras } from './plugin.js';

export const TYPECHECKER_TRANSFORM = '@webergency-utils/typechecker/transformer';
export const SERVER_TRANSFORM = '@webergency-utils/server/transformer';

export type TsPatchPlugin =
    {
        name?              : string
        transform?         : string
        after?             : boolean
        afterDeclarations? : boolean
    };

/**
 * `webergency-tsc` is a tsc wrapper, not ts-patch — stock tsc ignores `transform`
 * plugin entries. Always run the typechecker transformer (so `assert<T>()` is
 * rewritten) then any other listed before-transforms, then the server AOT plugin.
 */
export function collectBeforePluginIds( plugins: readonly TsPatchPlugin[] | undefined ): string[]
{
    const listed: string[] = [];

    for( const plugin of plugins ?? [])
    {
        if( !plugin.transform ){ continue }

        if( plugin.after || plugin.afterDeclarations ){ continue }

        if( plugin.transform === SERVER_TRANSFORM ){ continue }

        if( listed.includes( plugin.transform )){ continue }

        listed.push( plugin.transform );
    }

    if( !listed.includes( TYPECHECKER_TRANSFORM ))
    {
        listed.unshift( TYPECHECKER_TRANSFORM );
    }

    return listed;
}

export interface CreateBeforeTransformersOptions
{
    skipStaticDiagnostics? : boolean
}

export function createBeforeTransformers(
    program   : any,
    extras    : PluginExtras | undefined,
    plugins   : readonly TsPatchPlugin[] | undefined,
    configDir : string,
    options?  : CreateBeforeTransformersOptions
): any[]
{
    const require = createRequire( path.join( configDir, 'package.json' ));
    const factories: any[] = [];

    for( const id of collectBeforePluginIds( plugins ))
    {
        const factory = loadTransformerFactory( id, require );

        if( id === TYPECHECKER_TRANSFORM && options?.skipStaticDiagnostics )
        {
            factories.push( factory( program, { skipDiagnostics : true }));
        }
        else
        {
            factories.push( factory( program ));
        }
    }

    factories.push( compilerPlugin( program, undefined, extras ));

    return factories;
}

type TransformerFactoryFn = ( program: any, ...rest: unknown[]) => unknown;

function loadTransformerFactory( id: string, require: NodeRequire ): TransformerFactoryFn
{
    if( id === TYPECHECKER_TRANSFORM )
    {
        return typecheckerTransformer as TransformerFactoryFn;
    }

    const mod = require( id ) as { default? : TransformerFactoryFn } | TransformerFactoryFn;

    if( typeof mod === 'function' )
    {
        return mod;
    }

    if( mod && typeof mod.default === 'function' )
    {
        return mod.default;
    }

    throw new Error( `webergency-tsc: plugin "${id}" did not export a transformer factory` );
}

export function readTsPatchPlugins( compilerOptions: unknown ): TsPatchPlugin[]
{
    if( !compilerOptions || typeof compilerOptions !== 'object' ){ return [] }

    const plugins = ( compilerOptions as { plugins? : unknown }).plugins;

    if( !Array.isArray( plugins )){ return [] }

    return plugins.filter(( p ): p is TsPatchPlugin =>
        !!p
        && typeof p === 'object'
        && typeof ( p as TsPatchPlugin ).transform === 'string'
        && ( p as TsPatchPlugin ).transform!.length > 0
    );
}
