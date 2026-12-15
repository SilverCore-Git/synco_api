import type { Server, Socket } from 'socket.io';
import { boardHub } from '../board/instance.js';
import { registerBoardRoutes } from '../board/boardRoutes.js';

export default (io: Server, socket: Socket) => registerBoardRoutes(io, socket, boardHub);
