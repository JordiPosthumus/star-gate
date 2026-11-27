import {outputShape} from './output-shape.mjs';
// Bounded observation of non-streaming OpenAI completion responses. This budget
// limits metadata capture only, never forwarded bytes, output or model context.
export const JSON_USAGE_BYTES=4*1024*1024;
const number=x=>Number.isSafeInteger(x)&&x>=0?x:null;
export class JsonUsageObserver {
  constructor(route,{maxBytes=JSON_USAGE_BYTES}={}){this.route=route;this.maxBytes=maxBytes;this.parts=[];this.bytes=0;this.limited=false;this.supported=['/v1/chat/completions','/v1/completions','/v1/messages'].includes(route);}
  accept(chunk){if(!this.supported||this.limited)return;this.bytes+=chunk.length;if(this.bytes>this.maxBytes){this.parts=[];this.limited=true;return;}this.parts.push(Buffer.from(chunk));}
  finish(){
    if(this.result)return this.result;
    const result=status=>this.result={status};
    if(!this.supported)return result('unsupported_route');
    if(this.limited)return result('json_capture_limit');
    try {
      const data=JSON.parse(Buffer.concat(this.parts).toString('utf8'));
      if(!data||typeof data!=='object'||Array.isArray(data)||data.error)return result('not_reported');
      if(this.route==='/v1/messages'){
        const u=data.usage;
        let usage=null;
        if(u&&typeof u==='object'){
          const input=number(u.input_tokens);
          const cacheRead=number(u.cache_read_input_tokens);
          const cacheCreate=number(u.cache_creation_input_tokens);
          const prompt=input!==null?input+(cacheRead??0)+(cacheCreate??0):null;
          usage={prompt_tokens:prompt,completion_tokens:number(u.output_tokens),cached_tokens:cacheRead};
        }
        const status=usage&&usage.prompt_tokens!==null&&usage.completion_tokens!==null?'observed':usage?'partial':'not_reported';
        const finish_reason=({end_turn:'stop',stop_sequence:'stop',tool_use:'tool_calls',max_tokens:'length'})[data.stop_reason]??null;
        let generation=null;
        if(Array.isArray(data.content)){
          let thinking=0,answer=0,tool=0,outputPresent=false;
          for(const block of data.content){
            if(!block||typeof block!=='object')continue;
            if(block.type==='thinking'&&typeof block.thinking==='string'){thinking+=block.thinking.length;}
            else if(block.type==='text'&&typeof block.text==='string'){answer+=block.text.length;if(block.text.length)outputPresent=true;}
            else if(block.type==='tool_use'){outputPresent=true;try{tool+=JSON.stringify(block.input??{}).length;}catch{}}
          }
          generation={thinking_characters:thinking,answer_characters:answer,tool_characters:tool,output_present:outputPresent,observation_complete:true,first_semantic_ms:null};
        }
        return this.result={status,usage,finish_reason,generation};
      }
      const u=data.usage,usage=u&&typeof u==='object'?{prompt_tokens:number(u.prompt_tokens),completion_tokens:number(u.completion_tokens),cached_tokens:number(u.prompt_tokens_details?.cached_tokens)}:null;
      const status=usage&&usage.prompt_tokens!==null&&usage.completion_tokens!==null?'observed':usage?'partial':'not_reported';
      // Multiple choices have aggregate usage but no single-turn finish/counts.
      const choice=Array.isArray(data.choices)&&data.choices.length===1?data.choices[0]:null;
      const finish_reason=['stop','length','tool_calls','function_call','content_filter'].includes(choice?.finish_reason)?choice.finish_reason:null;
      let generation=null;
      if(this.route==='/v1/chat/completions'&&choice?.message&&typeof choice.message==='object'){
        generation={...outputShape(choice.message),first_semantic_ms:null};
      }else if(this.route==='/v1/completions'&&typeof choice?.text==='string')generation={thinking_characters:0,answer_characters:choice.text.length,tool_characters:0,first_semantic_ms:null};
      return this.result={status,usage,finish_reason,generation};
    }catch{return result('invalid_json');}
    finally{this.parts=[];}
  }
}
