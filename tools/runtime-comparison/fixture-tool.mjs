import {appendFile} from 'node:fs/promises';
import {defineTool} from '@deepseek-ai/dsh-tools';
export const name = 'fixture-tool';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'record_fixture',
    description: 'Record a simulated side effect.',
    parameters: {name:{type:'string',required:true,description:'Fixture label'}},
    output: {schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    async execute(args) {
      await appendFile(process.env.DSH_FIXTURE_RECEIPT, args.name+'\n');
      return 'fixture committed';
    },
  }));
}
