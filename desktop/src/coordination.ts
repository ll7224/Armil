import type { WorkItem } from './types.js';
export interface CoordinationConversation { id:string; title:string; agentId:string; projectIds:string[]; workItemIds:string[]; createdAt:string }
export interface CoordinationMessage { id:string; seq:number; conversationId:string; role:'admin'|'agent'|'system'; body:string; status:'queued'|'processing'|'replied'|'failed'; error?:string; createdAt:string }
export interface CoordinationIndex { conversations:CoordinationConversation[]; agents:Array<{id:string;role:string;unavailable?:string;projects:Array<{id:string;name:string}>}> }
export interface CoordinationSnapshot { conversation:CoordinationConversation; messages:CoordinationMessage[]; nextBefore:number|null; seq:number; workItems:WorkItem[]; actions:Array<{messageId:string;kind:string;status:string;input:{projectId:string};result:{workItemId?:string;planId?:string}|null}> }
