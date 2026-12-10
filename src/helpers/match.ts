import { BadRequestError } from '../errors.js';

const DEFAULT_DELIMITER = '/';
const NOOP_VALUE = ( value: string ) => value;
const ID_START = /^[$_\p{ID_Start}]$/u;
const ID_CONTINUE = /^[$\u200c\u200d\p{ID_Continue}]$/u;

/**
 * Encode a string into another string.
 */
export type Encode = ( value: string ) => string;

/**
 * Decode a string into another string.
 */
export type Decode = ( value: string ) => string;

export interface ParseOptions {
    /**
   * A function for encoding input strings.
   */
    encodePath? : Encode
}

export interface PathToRegexpOptions {
    /**
   * Matches the path completely without trailing characters. (default: `true`)
   */
    end?       : boolean
    /**
   * Allows optional trailing delimiter to match. (default: `true`)
   */
    trailing?  : boolean
    /**
   * Match will be case sensitive. (default: `false`)
   */
    sensitive? : boolean
    /**
   * The default delimiter for segments. (default: `'/'`)
   */
    delimiter? : string
}

export interface MatchOptions extends PathToRegexpOptions {
    /**
   * Function for decoding strings for params, or `false` to disable entirely. (default: `decodeURIComponent`)
   */
    decode? : Decode | false
}

export interface CompileOptions {
    /**
   * Function for encoding input strings for output into the path, or `false` to disable entirely. (default: `encodeURIComponent`)
   */
    encode?    : Encode | false
    /**
   * The default delimiter for segments. (default: `'/'`)
   */
    delimiter? : string
}

type TokenType =
  | '{'
  | '}'
  | 'wildcard'
  | 'param'
  | 'char'
  | 'escape'
  | 'end'
  // Reserved for use or ambiguous due to past use.
  | '('
  | ')'
  | '['
  | ']'
  | '+'
  | '?'
  | '!';

/**
 * Tokenizer results.
 */
interface LexToken {
    type     : TokenType
    index    : number
    value    : string
    pattern? : string
}

const SIMPLE_TOKENS: Record<string, TokenType> = {
  // Groups.
  '{' : '{',
  '}' : '}',
  // Reserved.
  '(' : '(',
  ')' : ')',
  '[' : '[',
  ']' : ']',
  '+' : '+',
  '?' : '?',
  '!' : '!'
};

/**
 * Escape a regular expression string.
 */
function escape( str: string ) 
{
    return str.replace( /[.+*?^${}()[\]|/\\]/g, '\\$&' );
}

/**
 * Plain text.
 */
export interface Text {
    type  : 'text'
    value : string
}

/**
 * A parameter designed to match arbitrary text within a segment.
 */
export interface Parameter {
    type     : 'param'
    name     : string
    pattern? : string
}

/**
 * A wildcard parameter designed to match multiple segments.
 */
export interface Wildcard {
    type : 'wildcard'
    name : string
}

/**
 * A set of possible tokens to expand when matching.
 */
export interface Group {
    type   : 'group'
    tokens : Token[]
}

/**
 * A token that corresponds with a regexp capture.
 */
export type Key = Parameter | Wildcard;

/**
 * A sequence of `path-to-regexp` keys that match capturing groups.
 */
export type Keys = Array<Key>;

/**
 * A sequence of path match characters.
 */
export type Token = Text | Parameter | Wildcard | Group;

/**
 * Tokenized path instance.
 */
export class TokenData 
{
    constructor(
        public readonly tokens: Token[],
        public readonly originalPath?: string
    ) { }
}

/**
 * ParseError is thrown when there is an error processing the path.
 */
export class PathError extends TypeError 
{
    constructor(
        message: string,
        public readonly originalPath: string | undefined
    ) 
    {
        let text = message;

        if( originalPath ) { text += `: ${originalPath}` }
        text += '; visit https://git.new/pathToRegexpError for info';
        super( text );
    }
}

/**
 * Parse a string for the raw tokens.
 */
export function parse( str: string, options: ParseOptions = {}): TokenData 
{
    const { encodePath = NOOP_VALUE } = options;
    const chars = [...str];
    const tokens: Array<LexToken> = [];
    let index = 0;
    let pos = 0;

    function name() 
    {
        let value = '';

        if( ID_START.test( chars[index])) 
        {
            do 
            {
                value += chars[index++];
            } while( ID_CONTINUE.test( chars[index]));
        }
        else if( chars[index] === '"' ) 
        {
            let quoteStart = index;

            while( index++ < chars.length ) 
            {
                if( chars[index] === '"' ) 
                {
                    index++;
                    quoteStart = 0;
                    break;
                }

                // Increment over escape characters.
                if( chars[index] === '\\' ) { index++ }

                value += chars[index];
            }

            if( quoteStart ) 
            {
                throw new PathError( `Unterminated quote at index ${quoteStart}`, str );
            }
        }

        if( !value ) 
        {
            throw new PathError( `Missing parameter name at index ${index}`, str );
        }

        return value;
    }

    while( index < chars.length ) 
    {
        const value = chars[index];
        const type = SIMPLE_TOKENS[value];

        if( type ) 
        {
            tokens.push({ type, index : index++, value });
        }
        else if( value === '\\' ) 
        {
            tokens.push({ type : 'escape', index : index++, value : chars[index++] });
        }
        else if( value === ':' ) 
        {
            const tokenStart = index;
            index++;
            const paramName = name();
            let pattern: string | undefined;

            if( index < chars.length && chars[index] === '(' ) 
            {
                const patternStart = index;
                let count = 1;
                index++;
                let patternValue = '';

                while( index < chars.length ) 
                {
                    const char = chars[index];
                    index++;

                    if( char === '\\' ) 
                    {
                        if( index >= chars.length ) 
                        {
                            throw new PathError( `Unterminated escape sequence in pattern at index ${index - 1}`, str );
                        }
                        patternValue += char + chars[index++];
                        continue;
                    }

                    if( char === '(' ) 
                    {
                        count++;
                    }
                    else if( char === ')' ) 
                    {
                        count--;
                    }

                    if( count === 0 ) 
                    {
                        break;
                    }

                    patternValue += char;
                }

                if( count ) 
                {
                    throw new PathError( `Unmatched "(" at index ${patternStart}`, str );
                }
                pattern = patternValue;
            }

            tokens.push({ type : 'param', index : tokenStart, value : paramName, pattern });
        }
        else if( value === '*' ) 
        {
            tokens.push({ type : 'wildcard', index : index++, value : name() });
        }
        else 
        {
            tokens.push({ type : 'char', index : index++, value });
        }
    }

    tokens.push({ type : 'end', index, value : '' });

    function consumeUntil( endType: TokenType ): Token[] 
    {
        const output: Token[] = [];

        while( true ) 
        {
            const token = tokens[pos++];

            if( token.type === endType ) { break }

            if( token.type === 'char' || token.type === 'escape' ) 
            {
                let path = token.value;
                let cur = tokens[pos];

                while( cur.type === 'char' || cur.type === 'escape' ) 
                {
                    path += cur.value;
                    cur = tokens[++pos];
                }

                output.push({
                    type  : 'text',
                    value : encodePath( path )
                });
                continue;
            }

            if( token.type === 'param' ) 
            {
                output.push({
                    type    : 'param',
                    name    : token.value,
                    pattern : token.pattern
                });
                continue;
            }

            if( token.type === 'wildcard' ) 
            {
                output.push({
                    type : 'wildcard',
                    name : token.value
                });
                continue;
            }

            if( token.type === '{' ) 
            {
                output.push({
                    type   : 'group',
                    tokens : consumeUntil( '}' )
                });
                continue;
            }

            throw new PathError(
                `Unexpected ${token.type} at index ${token.index}, expected ${endType}`,
                str
            );
        }

        return output;
    }

    return new TokenData( consumeUntil( 'end' ), str );
}

/**
 * Compile a string to a template function for the path.
 */
export function pathCompiler<P extends ParamData = ParamData>(
    path: Path,
    options: CompileOptions & ParseOptions = {}
) 
{
    const { encode = encodeURIComponent, delimiter = DEFAULT_DELIMITER } =
        options;
    const data = typeof path === 'object' ? path : parse( path, options );
    const fn = tokensToFunction( data.tokens, delimiter, encode );

    return function path( params: P = {} as P ) 
    {
        const [path, ...missing] = fn( params );

        if( missing.length ) 
        {
            throw new TypeError( `Missing parameters: ${missing.join( ', ' )}` );
        }

        return path;
    };
}

export type ParamData = Partial<Record<string, string | string[]>>;
export type PathFunction<P extends ParamData> = ( data?: P ) => string;

function tokensToFunction(
    tokens: Token[],
    delimiter: string,
    encode: Encode | false
) 
{
    const encoders = tokens.map(( token ) =>
        tokenToFunction( token, delimiter, encode )
    );

    return ( data: ParamData ) => 
    {
        const result: string[] = [''];

        for( const encoder of encoders ) 
        {
            const [value, ...extras] = encoder( data );
            result[0] += value;
            result.push( ...extras );
        }

        return result;
    };
}

/**
 * Convert a single token into a path building function.
 */
function tokenToFunction(
    token: Token,
    delimiter: string,
    encode: Encode | false
): ( data: ParamData ) => string[] 
{
    if( token.type === 'text' ) { return () => [token.value] }

    if( token.type === 'group' ) 
    {
        const fn = tokensToFunction( token.tokens, delimiter, encode );

        return ( data ) => 
        {
            const [value, ...missing] = fn( data );

            if( !missing.length ) { return [value] }

            return [''];
        };
    }

    const encodeValue = encode || NOOP_VALUE;

    if( token.type === 'wildcard' && encode !== false ) 
    {
        return ( data ) => 
        {
            const value = data[token.name];

            if( value == null ) { return ['', token.name] }

            if( !Array.isArray( value ) || value.length === 0 ) 
            {
                throw new TypeError( `Expected "${token.name}" to be a non-empty array` );
            }

            return [
                value
                    .map(( value, index ) => 
                    {
                        if( typeof value !== 'string' ) 
                        {
                            throw new TypeError(
                                `Expected "${token.name}/${index}" to be a string`
                            );
                        }

                        return encodeValue( value );
                    })
                    .join( delimiter )
            ];
        };
    }

    return ( data ) => 
    {
        const value = data[token.name];

        if( value == null ) { return ['', token.name] }

        if( typeof value !== 'string' ) 
        {
            throw new TypeError( `Expected "${token.name}" to be a string` );
        }

        return [encodeValue( value )];
    };
}

/**
 * A match result contains data about the path match.
 */
export interface MatchResult<P extends ParamData> {
    path   : string
    params : P
}

/**
 * A match is either `false` (no match) or a match result.
 */
export type Match<P extends ParamData> = false | MatchResult<P>;

/**
 * The match function takes a string and returns whether it matched the path.
 */
export type MatchFunction<P extends ParamData> = ( path: string ) => Match<P>;

/**
 * Supported path types.
 */
export type Path = string | TokenData;

/**
 * `decodeURIComponent` throws `URIError` on malformed percent-encoding (e.g. `%ZZ`).
 * A bad URL is the client's fault, so report 400 rather than letting it reach the
 * generic 500 handler.
 */
function safeDecode( decode: Decode, name: string ): Decode
{
    if( decode === decodeURIComponent )
    {
        return ( value: string ) =>
        {
            if( value.indexOf( '%' ) === -1 ) { return value }

            try
            {
                return decodeURIComponent( value );
            }
            catch
            {
                throw new BadRequestError( `Malformed percent-encoding in path parameter "${name}"` );
            }
        };
    }

    return ( value: string ) =>
    {
        try
        {
            return decode( value );
        }
        catch
        {
            throw new BadRequestError( `Malformed percent-encoding in path parameter "${name}"` );
        }
    };
}

/**
 * Transform a path into a match function.
 */
export function pathMatcher<P extends ParamData>(
    path: Path | Path[],
    options: MatchOptions & ParseOptions = {}
): MatchFunction<P> 
{
    const { decode = decodeURIComponent, delimiter = DEFAULT_DELIMITER } =
        options;
    const { regexp, keys } = pathToRE( path, options );

    const decoders = keys.map(( key ) => 
    {
        if( decode === false ) { return NOOP_VALUE }

        const decodeOne = safeDecode( decode, key.name );

        if( key.type === 'param' ) { return decodeOne }

        return ( value: string ) => value.split( delimiter ).map( v => decodeOne( v ));
    });

    return function match( input: string ): Match<P> 
    {
        const m = regexp.exec( input );

        if( !m ) { return false }

        const path = m[0];
        const params = Object.create( null );

        for( let i = 1; i < m.length; i++ ) 
        {
            if( m[i] === undefined ) { continue }

            const key = keys[i - 1];
            const decoder = decoders[i - 1];
            params[key.name] = decoder( m[i]);
        }

        return { path, params : params as P };
    };
}

export function pathToRE(
    path: Path | Path[],
    options: PathToRegexpOptions & ParseOptions = {}
) 
{
    const {
        delimiter = DEFAULT_DELIMITER,
        end = true,
        sensitive = true,
        trailing = true
    } = options;
    const keys: Keys = [];
    const flags = sensitive ? '' : 'i';
    const sources: string[] = [];

    for( const input of pathsToArray( path, [])) 
    {
        const data = typeof input === 'object' ? input : parse( input, options );
        sources.push( toRegExpSource( data.tokens, delimiter, keys, data.originalPath ));
    }

    let pattern = `^(?:${sources.join( '|' )})`;

    if( trailing ) { pattern += `(?:${escape( delimiter )}$)?` }
    pattern += end ? '$' : `(?=${escape( delimiter )}|$)`;

    const regexp = new RegExp( pattern, flags );

    return { regexp, keys };
}

/**
 * Convert a path or array of paths into a flat array.
 */
function pathsToArray( paths: Path | Path[], init: Path[]): Path[] 
{
    if( Array.isArray( paths )) 
    {
        for( const p of paths ) { pathsToArray( p, init ) }
    }
    else 
    {
        init.push( paths );
    }

    return init;
}

/**
 * Convert any capturing groups (`(...)` or named `(?<name>...)`) inside a custom
 * parameter regex into non-capturing `(?:...)` so `regexp.exec` group indices stay
 * aligned 1-to-1 with `keys`. Preserves escaped `\(`, character classes `[...]`,
 * non-capturing `(?:...)`, and lookarounds `(?=...)` / `(?!...)` / `(?<=...)` / `(?<!...)`.
 */
function toNonCapturingPattern( pattern: string ): string
{
    let out = '';
    let inCharClass = false;
    const len = pattern.length;

    for( let i = 0; i < len; i++ )
    {
        const ch = pattern[i];

        if( ch === '\\' )
        {
            out += ch;

            if( i + 1 < len )
            {
                out += pattern[++i];
            }

            continue;
        }

        if( inCharClass )
        {
            if( ch === ']' )
            {
                inCharClass = false;
            }

            out += ch;

            continue;
        }

        if( ch === '[' )
        {
            inCharClass = true;
            out += ch;

            continue;
        }

        if( ch === '(' )
        {
            if( pattern[i + 1] === '?' )
            {
                if( pattern[i + 2] === '<' && pattern[i + 3] !== '=' && pattern[i + 3] !== '!' )
                {
                    const closeAngle = pattern.indexOf( '>', i + 3 );

                    if( closeAngle !== -1 )
                    {
                        out += '(?:';
                        i = closeAngle;

                        continue;
                    }
                }

                out += ch;
            }
            else
            {
                out += '(?:';
            }

            continue;
        }

        out += ch;
    }

    return out;
}

/**
 * Transform a flat sequence of tokens into a regular expression.
 */
function toRegExpSource(
    tokens: Token[],
    delimiter: string,
    keys: Keys,
    originalPath: string | undefined
): string 
{
    let result = '';
    let backtrack = '';
    let isSafeSegmentParam = true;

    for( const token of tokens ) 
    {
        if( token.type === 'text' ) 
        {
            result += escape( token.value );
            backtrack += token.value;
            isSafeSegmentParam ||= token.value.includes( delimiter );
            continue;
        }

        if( token.type === 'group' ) 
        {
            const groupSource = toRegExpSource( token.tokens, delimiter, keys, originalPath );
            result += `(?:${groupSource})?`;
            backtrack = '';
            continue;
        }

        if( token.type === 'param' || token.type === 'wildcard' ) 
        {
            if( !isSafeSegmentParam && !backtrack ) 
            {
                throw new PathError(
                    `Missing text before "${token.name}" ${token.type}`,
                    originalPath
                );
            }

            if( token.type === 'param' ) 
            {
                const capture = token.pattern
                    ? `(${toNonCapturingPattern( token.pattern )})`
                    : `(${negate( delimiter, isSafeSegmentParam ? '' : backtrack )}+)`;
                result += capture;
            }
            else 
            {
                result += '([\\s\\S]+)';
            }

            keys.push( token );
            backtrack = '';
            isSafeSegmentParam = false;
            continue;
        }
    }

    return result;
}

/**
 * Block backtracking on previous text and ignore delimiter string.
 */
function negate( delimiter: string, backtrack: string ): string 
{
    if( backtrack.length < 2 ) 
    {
        if( delimiter.length < 2 ) { return `[^${escape( delimiter + backtrack )}]` }

        return `(?:(?!${escape( delimiter )})[^${escape( backtrack )}])`;
    }

    if( delimiter.length < 2 ) 
    {
        return `(?:(?!${escape( backtrack )})[^${escape( delimiter )}])`;
    }

    return `(?:(?!${escape( backtrack )}|${escape( delimiter )})[\\s\\S])`;
}