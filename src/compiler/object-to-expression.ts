import {
    ScriptTarget,
    SyntaxKind,
    factory,
    parseSourceText
} from '@webergency-utils/typechecker/ts-compat';
import { detachGeneratedExpression } from './detach-generated.js';

const HASH_IDENT_KEYS: Record<string, string> = {
    validator            : '__val_',
    returnTypeValidator  : '__val_',
    returnTypeSerializer : '__ser_',
    parser               : '__parse_',
    parserQuery          : '__parse_'
};

/** Rebuild a parsed decorator value as an expression, restoring `__raw_code__` verbatim. */
export function objectToExpression( obj: any ): any
{
    if( obj === null ) { return factory.createNull() }

    if( obj === undefined ) { return factory.createIdentifier( 'undefined' ) }

    if( typeof obj === 'string' ) { return factory.createStringLiteral( obj ) }

    if( typeof obj === 'number' )
    {
        return obj < 0
            ? factory.createPrefixUnaryExpression( SyntaxKind.MinusToken, factory.createNumericLiteral( String( -obj )))
            : factory.createNumericLiteral( String( obj ));
    }

    if( typeof obj === 'boolean' ) { return obj ? factory.createTrue() : factory.createFalse() }

    if( Array.isArray( obj ))
    {
        return factory.createArrayLiteralExpression( obj.map( item => objectToExpression( item )));
    }

    if( typeof obj === 'object' )
    {
        if( typeof obj.__raw_code__ === 'string' )
        {
            const handle = parseSourceText( 'temp_ast.ts', `(${obj.__raw_code__})`, ScriptTarget.Latest );

            try
            {
                const statement = handle.sourceFile.statements[0] as any;

                return detachGeneratedExpression( statement.expression );
            }
            finally
            {
                handle.dispose();
            }
        }
        const properties: any[] = [];

        for( const [key, value] of Object.entries( obj ))
        {
            const propName = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test( key )
                ? factory.createIdentifier( key )
                : factory.createStringLiteral( key );
            const prefix = HASH_IDENT_KEYS[key];

            if( prefix && typeof value === 'string' && value !== '' )
            {
                properties.push(
                    factory.createPropertyAssignment(
                        propName,
                        factory.createIdentifier( `${prefix}${value}` )
                    )
                );
            }
            else
            {
                properties.push(
                    factory.createPropertyAssignment(
                        propName,
                        objectToExpression( value )
                    )
                );
            }
        }

        return factory.createObjectLiteralExpression( properties, true );
    }
    throw new Error( `Unsupported object type: ${typeof obj}` );
}
