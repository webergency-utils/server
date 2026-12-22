import {
    EmitFlags,
    forEachChild,
    isTs7,
    setEmitFlags,
    setTextRange,
    stripNodePositions
} from '@webergency-utils/typechecker/ts-compat';

const NO_COMMENTS = EmitFlags.NoComments | EmitFlags.NoNestedComments;

/**
 * Generated validator / parser / serializer trees are parsed from templates, so
 * their `pos` values index into a throwaway file. Once those nodes are spliced
 * into a user source file, the emitter treats those positions as offsets in the
 * user text and reprints nearby comments in the middle of the generated JS.
 */
export function detachGeneratedExpression( expr: any ): any
{
    if( isTs7 )
    {
        const cloned = stripNodePositions( expr );
        const mark = ( node: any ): void =>
        {
            if( !node || typeof node !== 'object' ){ return }
            setEmitFlags( node, NO_COMMENTS );
            forEachChild( node, mark, ( arr: readonly any[]) =>
            {
                for( const child of arr )
                {
                    mark( child );
                }
            });
        };

        mark( cloned );

        return cloned;
    }

    const walk = ( node: any ): void =>
    {
        node.original = undefined;
        node.emitNode = undefined;
        setTextRange( node, { pos : -1, end : -1 });
        setEmitFlags( node, NO_COMMENTS );
        forEachChild( node, walk, ( arr: readonly any[]) =>
        {
            for( const child of arr )
            {
                walk( child );
            }
        });
    };

    walk( expr );

    return expr;
}
