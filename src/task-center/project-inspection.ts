/** 管理员主动巡检的建议，只有再次明确选择才转成任务。 */
import { z } from 'zod/v4';

export const InspectionSuggestionsSchema = z.object({
  suggestions: z.array(z.object({
    title: z.string().trim().min(1).max(200),
    goal: z.string().trim().min(1).max(8000),
    reason: z.string().trim().min(1).max(4000),
    acceptance: z.string().trim().min(1).max(4000),
  }).strict()).max(10),
}).strict();

export type InspectionSuggestionInput = z.infer<typeof InspectionSuggestionsSchema>['suggestions'][number];

export interface ProjectSuggestion extends InspectionSuggestionInput {
  id: string;
  projectId: string;
  messageId: string;
  commit: string;
  status: 'proposed' | 'accepted' | 'rejected';
  workItemId?: string;
  createdAt: string;
  decidedAt?: string;
}
