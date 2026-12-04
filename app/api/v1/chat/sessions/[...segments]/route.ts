import { proxyChatSessions } from "@/lib/agent/chatProxy";
type Context = { params: Promise<{ segments: string[] }> };
export const GET = async (request: Request, context: Context) => proxyChatSessions(request, (await context.params).segments);
export const DELETE = async (request: Request, context: Context) => proxyChatSessions(request, (await context.params).segments);
export const POST = async (request: Request, context: Context) => proxyChatSessions(request, (await context.params).segments);
