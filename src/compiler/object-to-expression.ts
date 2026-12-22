import ts from 'typescript';
import { detachGeneratedExpression } from './detach-generated.js';

const HASH_IDENT_KEYS: Record<string, string> = {
    validator            : '__val_',
    returnTypeValidator  : '__val_',
    returnTypeSerializer : '__ser_',
    parser               : '__parse_',
    parserQuery          : '__parse_'
};

/** Rebuild a parsed decorator value as an expression, restoring `__raw_code__` verbatim. */
export function objectToExpression( obj: any ): ts.Expression 
{
    if( obj === null ) { return ts.factory.createNull() }

    if( obj === undefined ) { return ts.factory.createIdentifier( 'undefined' ) }

    if( typeof obj === 'string' ) { return ts.factory.createStringLiteral( obj ) }

    if( typeof obj === 'number' )
    {
        return obj < 0
            ? ts.factory.createPrefixUnaryExpression( ts.SyntaxKind.MinusToken, ts.factory.createNumericLiteral( String( -obj )))
            : ts.factory.createNumericLiteral( String( obj ));
    }

    if( typeof obj === 'boolean' ) { return obj ? ts.factory.createTrue() : ts.factory.createFalse() }

    if( Array.isArray( obj )) 
    {
        return ts.factory.createArrayLiteralExpression( obj.map( item => objectToExpression( item )));
    }

    if( typeof obj === 'object' ) 
    {
        if( typeof obj.__raw_code__ === 'string' ) 
        {
            const tempSourceFile = ts.createSourceFile( 'temp_ast.ts', `(${obj.__raw_code__})`, ts.ScriptTarget.Latest, true );
            const statement = tempSourceFile.statements[0] as ts.ExpressionStatement;

            return detachGeneratedExpression( statement.expression );
        }
        const properties: ts.ObjectLiteralElementLike[] = [];

        for( const [key, value] of Object.entries( obj )) 
        {
            const propName = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test( key )
                ? ts.factory.createIdentifier( key )
                : ts.factory.createStringLiteral( key );
            const prefix = HASH_IDENT_KEYS[key];

            if( prefix && typeof value === 'string' && value !== '' ) 
            {
                properties.push(
                    ts.factory.createPropertyAssignment(
                        propName,
                        ts.factory.createIdentifier( `${prefix}${value}` )
                    )
                );
            }
            else 
            {
                properties.push(
                    ts.factory.createPropertyAssignment(
                        propName,
                        objectToExpression( value )
                    )
                );
            }
        }

        return ts.factory.createObjectLiteralExpression( properties, true );
    }
    throw new Error( `Unsupported object type: ${typeof obj}` );
}
