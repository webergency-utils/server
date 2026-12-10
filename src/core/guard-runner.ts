import { EndpointMetadata, ServerResponse, ParamMetadata } from './types.js';
import { ServerRequest } from './server-request.js';
import { SecurityOptions } from '../decorators.js';
import { ApplicationRegistry, getRegistry } from './registry.js';
import { RequestProcessor } from './request-processor.js';
import { getGuardMeta } from './symbols.js';

function guardHostClass( registry: ApplicationRegistry, name: string, instance: any ): any
{
    const registered = registry.providers.get( name );

    if( typeof registered === 'function' ){ return registered }

    const ctor = instance?.constructor;

    if( typeof ctor === 'function' && ctor !== Object ){ return ctor }

    return instance;
}

function classGuardParams( registry: ApplicationRegistry, name: string, instance: any, fallback: ParamMetadata[]): ParamMetadata[]
{
    return getGuardMeta( guardHostClass( registry, name, instance ))?.params ?? fallback;
}

/**
 * Parameter sources a guard may declare. Anything else consumes the next AOT-emitted
 * resolver instead — that is how literal arguments like `@Protect( RoleGuard, 'admin' )`
 * reach the guard.
 */
const GUARD_PARAM_SOURCES = new Set([
    'Request', 'Response', 'WebSocket', 'Param', 'Body', 'RawBody', 'BodyHash', 'Header', 'Headers',
    'Cookies', 'Cookie', 'Query', 'Context', 'Inject', 'Ip', 'Url', 'Hostname', 'Path', 'Peer',
    'File', 'Files'
]);

export interface GuardRunOptions {
    /** Shared validation context; a guard param may fail validation into it. */
    ctx              : any
    controller       : any
    controllerModule : any
    securityConfig?  : SecurityOptions
    /** Backs `@Response`; absent for the WS upgrade and RPC paths, which have no bag. */
    response?        : ServerResponse
    /** Lazy factory for `@Response` when not pre-allocated. */
    getResponse?     : () => ServerResponse
    /** Backs `@ConnectedSocket`. Guards always run before a socket exists, so this is null. */
    websocket?       : any
    /** Runs before each guard, e.g. to abort a timed-out request. */
    beforeEach?      : () => void
}

/**
 * Run an endpoint's guards. Shared by the HTTP pipeline, the RPC pipeline, and the
 * WebSocket upgrade so that a guard sees the same parameter sources everywhere.
 */
export async function invokeGuards(
    metadata: EndpointMetadata,
    req: ServerRequest | Request,
    options: GuardRunOptions
): Promise<void>
{
    if( metadata.guards.length === 0 ) { return }

    const sreq = ServerRequest.from( req, { security : options.securityConfig });
    const registry = getRegistry();
    const websocket = options.websocket ?? null;

    for( const g of metadata.guards )
    {
        options.beforeEach?.();

        const guardModule = g.type === 'class' ? registry.getTokenModule( g.name ) : options.controllerModule;
        const guardInstance = g.type === 'class' ? await registry.getGuard( g.name, guardModule ) : options.controller;
        const guardMethod = g.type === 'class' ? guardInstance.use : guardInstance[g.name];
        const params = g.type === 'class'
            ? classGuardParams( registry, g.name, guardInstance, g.params )
            : g.params;

        const args: any[] = [];
        let resolverIdx = 0;

        for( const p of params )
        {
            if( GUARD_PARAM_SOURCES.has( p.source ))
            {
                const resBag = p.source === 'Response'
                    ? ( options.response ?? options.getResponse?.())
                    : options.response;

                args.push( await RequestProcessor.resolveParam(
                    p,
                    sreq,
                    options.ctx,
                    options.securityConfig,
                    guardModule,
                    websocket,
                    resBag,
                    true
                ));
            }
            else
            {
                args.push( g.resolvers[resolverIdx++]);
            }
        }

        if( !options.ctx.success ){ return }

        await guardMethod.apply( guardInstance, args.length > 0 ? args : g.resolvers );
    }
}
