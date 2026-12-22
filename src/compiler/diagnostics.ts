import {
    DiagnosticCategory,
    getLineAndCharacterOfPosition,
    getNodeStart,
    getNodeWidth,
    getSourceFileOfNode
} from '@webergency-utils/typechecker/ts-compat';
import { flattenDiagnosticMessage } from './compat.js';

/**
 * Codes are ours, not TypeScript's; they sit well above the compiler's range so a reader
 * can tell where the message came from.
 */
export const DiagnosticCode = {
    DECORATOR_MISUSE  : 90001,
    UNRESOLVED_CLASS  : 90002,
    INVALID_SIGNATURE : 90003,
    SCHEMA_GENERATION : 90004,
    DUPLICATE_CLASS   : 90005,
    DI_VISIBILITY     : 90006
} as const;

export type DiagnosticLike =
    {
        file?       : any
        start?      : number
        length?     : number
        messageText : any
        category    : number
        code        : number
        source?     : string
    };

export type DiagnosticSink = ( diagnostic: DiagnosticLike ) => void;

/**
 * Collects compile problems as diagnostics so a host can print them the way tsc does.
 *
 * Hosts that understand diagnostics (webergency-tsc, ts-patch) pass a sink and get normal
 * `file:line:col - error TS90001` output. Hosts that do not (the dev-time `register` loader,
 * a bare transform) see `throwIfErrors()` raise the same messages, so a mistake is
 * never silently compiled away.
 */
export class DiagnosticReporter
{
    private readonly collected : DiagnosticLike[] = [];

    public constructor( private readonly sink?: DiagnosticSink ) {}

    public get diagnostics(): readonly DiagnosticLike[]
    {
        return this.collected;
    }

    public get errors(): DiagnosticLike[]
    {
        return this.collected.filter( d => d.category === DiagnosticCategory.Error );
    }

    /** True when a host is printing diagnostics itself, so nothing needs to be thrown. */
    public get reportsToHost(): boolean
    {
        return this.sink !== undefined;
    }

    public error( node: any, code: number, messageText: string ): void
    {
        this.add( node, code, messageText, DiagnosticCategory.Error );
    }

    public warning( node: any, code: number, messageText: string ): void
    {
        this.add( node, code, messageText, DiagnosticCategory.Warning );
    }

    private add( node: any, code: number, messageText: string, category: number ): void
    {
        const file = getSourceFileOfNode( node );
        const diagnostic: DiagnosticLike = {
            file,
            start  : getNodeStart( node ),
            length : getNodeWidth( node ),
            messageText,
            category,
            code,
            source : 'webergency'
        };

        this.collected.push( diagnostic );
        this.sink?.( diagnostic );
    }

    /** `[Compile Error] file:line:col - message`, one per line. */
    public formatErrors(): string
    {
        return this.errors.map(( d ) =>
        {
            const message = flattenDiagnosticMessage( d.messageText, '\n' );

            if( !d.file || d.start === undefined ) { return `[Compile Error] ${message}` }

            const { line, character } = getLineAndCharacterOfPosition( d.file, d.start );

            return `[Compile Error] ${d.file.fileName}:${line + 1}:${character + 1} - ${message}`;
        }).join( '\n' );
    }

    /** For hosts without diagnostic support: surface errors the only way they will notice. */
    public throwIfErrors(): void
    {
        if( this.reportsToHost || this.errors.length === 0 ) { return }

        throw new Error( this.formatErrors());
    }
}
