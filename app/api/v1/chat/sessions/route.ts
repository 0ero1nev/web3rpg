import { proxyChatSessions } from "@/lib/agent/chatProxy";
export const GET = (request: Request) => proxyChatSessions(request);
export const POST = (request: Request) => proxyChatSessions(request);
