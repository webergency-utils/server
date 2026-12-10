/**
 * Benchmark suite for the hot paths of @webergency-utils/server.
 *
 *   npm run bench
 *   npm run bench -- --json
 *
 * Reported for information only — the numbers are machine dependent and never gate a build.
 */
import { Bench, type Task } from 'tinybench';
import { routerSuite } from './router.bench.js';
import { diSuite } from './di.bench.js';
import { validatorSuite } from './validator.bench.js';
import { httpSuite } from './http.bench.js';

interface JsonTaskResult
{
    name       : string
    opsPerSec? : number
    meanUs?    : number
    p75Us?     : number
    p99Us?     : number
    rmePct?    : number
    samples?   : number
    error?     : boolean
}

interface JsonSuiteResult
{
    suite : string
    tasks : JsonTaskResult[]
}

function serializeTasks( tasks: Task[]): JsonTaskResult[]
{
    return tasks.map(( task ) =>
    {
        const result = task.result;

        if( !result || !( 'latency' in result ))
        {
            return { name : task.name, error : true };
        }

        return {
            name      : task.name,
            opsPerSec : Number( result.throughput.mean.toFixed( 2 )),
            meanUs    : Number(( result.latency.mean * 1000 ).toFixed( 3 )),
            p75Us     : Number(( result.latency.p75 * 1000 ).toFixed( 3 )),
            p99Us     : Number(( result.latency.p99 * 1000 ).toFixed( 3 )),
            rmePct    : Number( result.latency.rme.toFixed( 2 )),
            samples   : result.latency.samplesCount
        };
    });
}

async function runSuites(): Promise<void>
{
    await routerSuite();
    await diSuite();
    await validatorSuite();
    await httpSuite();
}

async function main(): Promise<void>
{
    const jsonMode = process.argv.includes( '--json' );

    if( !jsonMode )
    {
        console.log( `@webergency-utils/server benchmarks on node ${process.version}` );
        await runSuites();

        return;
    }

    const suites: JsonSuiteResult[] = [];
    const origRun = Bench.prototype.run;
    const origLog = console.log;
    let pendingTasks: Task[] | null = null;

    Bench.prototype.run = async function ( ...args: Parameters<Bench['run']> )
    {
        const res = await origRun.apply( this, args );
        pendingTasks = [ ...this.tasks ];

        return res;
    };

    console.log = ( ...args: any[]) =>
    {
        if( pendingTasks && typeof args[0] === 'string' && args[0].startsWith( '\n' ))
        {
            suites.push({
                suite : args[0].slice( 1 ),
                tasks : serializeTasks( pendingTasks )
            });
            pendingTasks = null;
        }
    };

    try
    {
        await runSuites();
    }
    finally
    {
        Bench.prototype.run = origRun;
        console.log = origLog;
    }

    if( pendingTasks )
    {
        suites.push({
            suite : 'unknown',
            tasks : serializeTasks( pendingTasks )
        });
    }

    console.log( JSON.stringify({
        runtime   : 'node',
        version   : process.version,
        platform  : process.platform,
        arch      : process.arch,
        timestamp : new Date().toISOString(),
        suites
    }, null, 2 ));
}

main().catch(( error ) =>
{
    console.error( '[bench] failed:', error );
    process.exitCode = 1;
});
