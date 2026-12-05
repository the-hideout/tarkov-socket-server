import WebSocket, { WebSocketServer } from 'ws';

const wss = new WebSocketServer({
    port: process.env.PORT || 8080,
});

const originFilters = JSON.parse(process.env.ORIGIN_FILTER ?? '[]').map(str => new RegExp(str));


const debugLogging = process.env.LOG_LEVEL === 'debug';

// sessionID -> Set of sockets registered with that sessionID
const sessions = new Map();

const addSession = (ws) => {
    let clients = sessions.get(ws.sessionID);
    if (!clients) {
        clients = new Set();
        sessions.set(ws.sessionID, clients);
    }
    clients.add(ws);
};

const removeSession = (ws) => {
    const clients = sessions.get(ws.sessionID);
    if (!clients) {
        return;
    }
    clients.delete(ws);
    if (clients.size === 0) {
        sessions.delete(ws.sessionID);
    }
};

const sendMessage = (sessionID, type, data) => {
    const clients = sessions.get(sessionID);
    if (!clients) {
        return;
    }
    const payload = JSON.stringify({
        type: type,
        data: data,
    });
    for (const client of clients) {
        if (client.readyState !== WebSocket.OPEN) {
            continue;
        }
        client.send(payload);
    }
};

const checkConnected = (sessionID, returnID) => {
    let connected = false;
    const clients = sessions.get(sessionID);
    if (clients) {
        for (const client of clients) {
            if (client.readyState === WebSocket.OPEN) {
                connected = true;
                break;
            }
        }
    }
    sendMessage(returnID, 'connectionStatus', {connected});
};

const pingInterval = setInterval(() => {
    console.info(`active clients: ${wss.clients.size}`);

    wss.clients.forEach((client) => {
        // if ping is pending from last tick, no response was received
        // so we terminate the connection
        if (client.isAlive === false) {
            console.warn(`Terminating ${client.sessionID} ${client.remoteAddress}`);
            client.terminate();
            return;
        }

        client.isAlive = false;
        if (client.nativePing) {
            client.ping();
            return;
        }
        client.send(JSON.stringify({
            type: 'ping',
        }));
    });
}, 30000);

wss.on('connection', (ws, req) => {
    const url = new URL(`http://localhost${req.url}`);
    ws.sessionID = url.searchParams.get('sessionid');
    ws.remoteAddress = req.headers['cf-connecting-ip']
        ?? req.headers['x-forwarded-for']
        ?? req.socket.remoteAddress;
    ws.origin = req.headers.origin;
    if (!ws.sessionID) {
        console.warn(`Terminated connection missing sessionID: ${ws.sessionID} from ${ws.remoteAddress}`);
        ws.terminate();
        return;
    }

    if (process.env.REQUIRE_ORIGIN === 'true' && !req.headers.origin) {
        ws.terminate();
        console.warn(`Terminated connection missing origin header: ${ws.sessionID} from ${ws.remoteAddress}`);
        return;
    }

    if (ws.origin) {
        for (const rx of originFilters) {
            if (!ws.origin.match(rx)) {
                continue;
            }
            ws.terminate();
            console.warn(`Terminated connection; filtered origin ${rx}: ${ws.sessionID} from ${ws.remoteAddress}`);
            return;
        }
    }

    if (process.env.FORCE_HOST && req.headers.host !== process.env.FORCE_HOST) {
        ws.terminate();
        console.warn(`Terminated connection to invalid host ${req.headers.host}: ${ws.sessionID} from ${ws.remoteAddress}`);
        return;
    }

    if (!req.headers.origin?.startsWith('http')) {
        ws.nativePing = true;
    }

    console.info(`Client connected ${ws.sessionID} from ${ws.remoteAddress} ${ws.origin}`);

    ws.isAlive = true;
    addSession(ws);

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('message', (rawMessage) => {
        let message;
        try {
            message = JSON.parse(rawMessage);
        } catch (error) {
            console.error(`Error parsing message ${ws.sessionID} ${ws.remoteAddress}: ${rawMessage.toString()}`);
            return;
        }
        if (message.type === 'pong') {
            ws.isAlive = true;
            return;
        }

        if (debugLogging) {
            console.debug(`${ws.sessionID} sent: ${JSON.stringify(message)}`);
        }

        const sessionID = message.sessionID;
        if (!sessionID) {
            console.warn(`${ws.sessionID} ${ws.remoteAddress}, sent missing sessionID: ${JSON.stringify(message)}`);
            return;
        }

        if (message.type === 'command') {
            sendMessage(sessionID, 'command', message.data);
            return;
        }

        if (message.type === 'isConnected') {
            if (!ws.sessionID.startsWith(sessionID)) {
                console.warn(`${ws.sessionID} ${ws.remoteAddress}, requested restricted connection status: ${JSON.stringify(message)}`);
                return;
            }
            checkConnected(sessionID, ws.sessionID);
            return;
        }

        if (message.type === 'debug') {
            sendMessage(sessionID, 'debug', message.data);
            return;
        }

        console.warn(`Unrecognized message type ${ws.sessionID} ${ws.remoteAddress}: ${JSON.stringify(message)}`);
    });

    ws.on('error', (error) => {
        console.error(`Client error ${ws.sessionID} ${ws.remoteAddress}`, error.stack);
    });

    ws.on('close', () => {
        removeSession(ws);
        console.info(`Client disconnected ${ws.sessionID}`);
    });
});

wss.on('error', error => {
    console.error('Server error', error);
});

wss.on('close', () => {
    clearInterval(pingInterval);
});

process.on('uncaughtException', (error) => {
    console.error('Uncaught Exception', error.stack);
}); 
