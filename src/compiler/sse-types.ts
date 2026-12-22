import {
    getAliasSymbol,
    getPropertyOfType,
    getSymbolName,
    getTypeArguments,
    getTypeOfSymbol,
    getTypeSymbol
} from '@webergency-utils/typechecker/ts-compat';

const STREAM_TYPE_NAMES = new Set([
    'AsyncGenerator',
    'AsyncIterable',
    'AsyncIterableIterator',
    'Generator',
    'Iterable',
    'IterableIterator'
]);

/**
 * For @Sse handlers: unwrap AsyncGenerator/Iterable yield type, then prefer the `data`
 * property type when the yield looks like an SSE envelope.
 */
export function unwrapSsePayloadType( returnType: any, checker: any ): any | undefined
{
    let type = returnType;
    const symbolName = getSymbolName( getAliasSymbol( type )) || getSymbolName( getTypeSymbol( type ));

    if( symbolName && STREAM_TYPE_NAMES.has( symbolName ))
    {
        let typeArgs: readonly any[] | undefined;

        try
        {
            typeArgs = getTypeArguments( checker, type );
        }
        catch
        {
            typeArgs = type.typeArguments;
        }

        if( !typeArgs?.[0]){ return undefined }
        type = typeArgs[0];
    }

    const dataProp = getPropertyOfType( checker, type, 'data' );

    if( dataProp )
    {
        return getTypeOfSymbol( checker, dataProp );
    }

    return type;
}
