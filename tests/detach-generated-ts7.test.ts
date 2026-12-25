import { describe, it, expect, vi } from 'vitest';

const setEmitFlagsMock = vi.fn();
const stripNodePositionsMock = vi.fn(( expr: any ) => expr );

vi.mock( '@webergency-utils/typechecker/ts-compat', () =>
{
    return {
        EmitFlags : {
            NoComments       : 1,
            NoNestedComments : 2
        },
        isTs7              : true,
        setEmitFlags       : ( node: any, flags: number ) => setEmitFlagsMock( node, flags ),
        setTextRange       : vi.fn(),
        stripNodePositions : ( expr: any ) => stripNodePositionsMock( expr ),
        forEachChild       : ( node: any, cbNode: ( n: any ) => void, cbArray?: ( arr: readonly any[]) => void ) =>
        {
            if( node.child !== undefined )
            {
                cbNode( node.child );
            }

            if( node.children !== undefined && cbArray )
            {
                cbArray( node.children );
            }
        }
    };
});

import { detachGeneratedExpression } from '../src/compiler/detach-generated.js';

describe( 'detachGeneratedExpression (TS 7.1+ path)', () =>
{
    it( 'should strip node positions and mark every object node with NoComments flags', () =>
    {
        // Arrange
        const leafA = { kind : 'leafA' };
        const leafB = { kind : 'leafB' };
        const nested = { kind : 'nested', children : [ leafB, null ] };
        const root = { kind : 'root', child : leafA, children : [ nested ] };
        setEmitFlagsMock.mockClear();
        stripNodePositionsMock.mockClear();

        // Act
        const result = detachGeneratedExpression( root );

        // Assert
        expect( result ).toBe( root );
        expect( stripNodePositionsMock ).toHaveBeenCalledWith( root );
        expect( setEmitFlagsMock ).toHaveBeenCalledTimes( 4 );
        expect( setEmitFlagsMock ).toHaveBeenCalledWith( root, 3 );
        expect( setEmitFlagsMock ).toHaveBeenCalledWith( leafA, 3 );
        expect( setEmitFlagsMock ).toHaveBeenCalledWith( nested, 3 );
        expect( setEmitFlagsMock ).toHaveBeenCalledWith( leafB, 3 );
    });
});
