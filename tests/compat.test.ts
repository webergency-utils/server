import { describe, it, expect } from 'vitest';
import {
    parseSourceText,
    ScriptKind,
    ScriptTarget
} from '@webergency-utils/typechecker/ts-compat';
import {
    getProgramChecker,
    getProgramSourceFiles,
    getMemberNameText,
    flattenDiagnosticMessage
} from '../src/compiler/compat.js';

describe( 'compiler/compat', () =>
{
    it( 'should resolve TypeChecker across program shapes and throw for unsupported ones', () =>
    {
        // Arrange
        const checkerA = { name : 'checkerA' };
        const checkerB = { name : 'checkerB' };
        const checkerC = { name : 'checkerC' };

        // Act / Assert
        expect( getProgramChecker({ checker : checkerA })).toBe( checkerA );
        expect( getProgramChecker({ getTypeChecker : () => checkerB })).toBe( checkerB );
        expect( getProgramChecker({ getProject : () => ({ checker : checkerC }) })).toBe( checkerC );
        expect(() => getProgramChecker({})).toThrow( 'Unsupported program object: could not obtain TypeChecker.' );
    });

    it( 'should resolve source files from getSourceFileNames or return empty array', () =>
    {
        // Arrange
        const sfA = { fileName : 'a.ts' };
        const map = new Map<string, any>([[ 'a.ts', sfA ]]);
        const programWithNames = {
            getSourceFileNames : () => [ 'a.ts', 'missing.ts' ],
            getSourceFile      : ( name: string ) => map.get( name )
        };

        // Act / Assert
        expect( getProgramSourceFiles({ getSourceFiles : () => [ sfA ] })).toEqual([ sfA ]);
        expect( getProgramSourceFiles( programWithNames )).toEqual([ sfA ]);
        expect( getProgramSourceFiles({})).toEqual([]);
    });

    it( 'should extract member name text for identifiers, literals, and computed names', () =>
    {
        // Arrange
        const { sourceFile } = parseSourceText(
            'names.ts',
            'class A { foo = 1; "bar" = 2; 3 = 3; [sym] = 4; }',
            ScriptTarget.Latest,
            ScriptKind.TS
        );
        const cls = sourceFile.statements[0];
        const members = cls.members;

        // Act / Assert
        expect( getMemberNameText( members[0].name, sourceFile )).toBe( 'foo' );
        expect( getMemberNameText( members[1].name, sourceFile )).toBe( 'bar' );
        expect( getMemberNameText( members[2].name, sourceFile )).toBe( '3' );
        expect( getMemberNameText( members[3].name, sourceFile )).toBe( '[sym]' );
    });

    it( 'should flatten string, TS 7.1 messageChain, TS 5/6 next, and fallback values', () =>
    {
        // Assert
        expect( flattenDiagnosticMessage( undefined )).toBe( '' );
        expect( flattenDiagnosticMessage( 'simple' )).toBe( 'simple' );
        expect( flattenDiagnosticMessage({
            text         : 'root',
            messageChain : [{ text : 'child1' }, { text : 'child2' }]
        })).toBe( 'root\n  child1\n  child2' );
        expect( flattenDiagnosticMessage({ text : 'nochain' })).toBe( 'nochain' );
        expect( flattenDiagnosticMessage({
            messageText : 'ts5',
            next        : [{ messageText : 'detail' }]
        })).toBe( 'ts5\n  detail' );
        expect( flattenDiagnosticMessage({ messageText : 'single' })).toBe( 'single' );
        expect( flattenDiagnosticMessage( 42 )).toBe( '42' );
    });
});
