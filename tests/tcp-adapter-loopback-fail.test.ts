import { EventEmitter } from 'node:events';
import { describe, it, expect, vi } from 'vitest';

const createServerMock = vi.fn();

vi.mock( 'node:net', async () =>
{
    const actual = await vi.importActual<typeof import( 'node:net' )>( 'node:net' );

    return {
        ...actual,
        default : {
            ...actual.default,
            createServer : ( ...args: any[]) => createServerMock( ...args )
        },
        createServer : ( ...args: any[]) => createServerMock( ...args )
    };
});

import { TcpMessageAdapter } from '../src/microservice/tcp-adapter.js';

describe( 'TcpMessageAdapter loopback bind failure', () =>
{
    it( 'throws the last EADDRNOTAVAIL/EAFNOSUPPORT error when no loopback interface can bind', async () =>
    {
        // Arrange
        createServerMock.mockImplementation(() =>
        {
            const emitter = new EventEmitter() as any;
            emitter.listen = () =>
            {
                const err = Object.assign( new Error( 'addr not available' ), { code : 'EADDRNOTAVAIL' });
                queueMicrotask(() => emitter.emit( 'error', err ));
            };
            emitter.close = ( cb?: () => void ) => { cb?.() };

            return emitter;
        });

        const adapter = new TcpMessageAdapter( 45123 );

        // Act / Assert
        await expect( adapter.listen( async () => 'ok' )).rejects.toThrow( 'addr not available' );
    });
});
