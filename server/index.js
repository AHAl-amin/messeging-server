import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import dns from 'dns';

import User from './models/User.js';
import Message from './models/Message.js';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

// Configure Node DNS to use Google's DNS to prevent querySrv ECONNREFUSED errors
dns.setServers(['8.8.8.8', '8.8.4.4']);

// Connect to MongoDB
const mongoURI = process.env.MONGO_URI;
mongoose.connect(mongoURI)
    .then(() => console.log('Connected to MongoDB'))
    .catch((err) => console.error('MongoDB connection error:', err));


// Map of user IDs to socket IDs
const userSockets = new Map();

// REST APIs
// Register
app.post('/register', async (req, res) => {
    const { name, email, password } = req.body;
    if (!name || !email || !password) {
        return res.status(400).json({ error: 'Name, email and password are required' });
    }

    try {
        const existingUser = await User.findOne({ email });
        if (existingUser) {
            return res.status(400).json({ error: 'User already exists' });
        }

        const newUser = new User({
            id: Date.now().toString(),
            name,
            email,
            password
        });

        await newUser.save();

        res.status(201).json({ message: 'User registered successfully', user: { id: newUser.id, name: newUser.name, email: newUser.email } });
    } catch (error) {
        console.error('Registration error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Login
app.post('/login', async (req, res) => {
    const { email, password } = req.body;

    try {
        const user = await User.findOne({ email, password });

        if (!user) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }

        res.status(200).json({ message: 'Logged in successfully', user: { id: user.id, name: user.name, email: user.email } });
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get all users
app.get('/users', async (req, res) => {
    const { currentUserId } = req.query;

    try {
        const usersData = await User.find({}, '-password').lean(); // Exclude password field

        let users = [];

        for (let u of usersData) {
            let lastMessage = null;
            if (currentUserId) {
                // Find messages between currentUserId and u.id
                const messages = await Message.find({
                    $or: [
                        { senderId: currentUserId, receiverId: u.id },
                        { senderId: u.id, receiverId: currentUserId }
                    ]
                }).sort({ timestamp: -1 }).limit(1).lean();

                if (messages.length > 0) {
                    lastMessage = messages[0];
                }
            }

            users.push({
                id: u.id,
                name: u.name,
                email: u.email,
                lastMessage: lastMessage ? lastMessage.text : null,
                lastMessageTimestamp: lastMessage ? lastMessage.timestamp : null,
                lastMessageSenderId: lastMessage ? lastMessage.senderId : null
            });
        }

        if (currentUserId) {
            // Sort users so that those with the most recent messages appear first
            users.sort((a, b) => {
                const timeA = a.lastMessageTimestamp ? new Date(a.lastMessageTimestamp).getTime() : 0;
                const timeB = b.lastMessageTimestamp ? new Date(b.lastMessageTimestamp).getTime() : 0;
                return timeB - timeA;
            });
        }

        res.status(200).json(users);
    } catch (error) {
        console.error('Fetch users error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// Get messages for two users
app.get('/messages/:user1/:user2', async (req, res) => {
    const { user1, user2 } = req.params;

    try {
        const filteredMessages = await Message.find({
            $or: [
                { senderId: user1, receiverId: user2 },
                { senderId: user2, receiverId: user1 }
            ]
        }).sort({ timestamp: 1 }).lean();

        res.status(200).json(filteredMessages);
    } catch (error) {
        console.error('Fetch messages error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});


// Socket Interface
io.on('connection', (socket) => {
    console.log(`Socket connected: ${socket.id}`);

    // Register user socket
    socket.on('register_socket', (userId) => {
        userSockets.set(userId, socket.id);
        console.log(`User ${userId} mapped to socket ${socket.id}`);

        // Broadcast active users logic can go here
        io.emit('online_users', Array.from(userSockets.keys()));
    });

    // Private Messaging
    socket.on('private_message', async (payload) => {
        const { id, senderId, receiverId, text, replyTo } = payload;

        try {
            // Save to MongoDB
            const newMessage = new Message({
                id: id || Date.now().toString(),
                senderId,
                receiverId,
                text,
                ...(replyTo ? { replyTo } : {})
            });
            console.log('📝 Saving new message with ID:', newMessage.id);
            await newMessage.save();
            console.log('✅ Message saved successfully');

            // Only emit to receiver — sender uses optimistic UI (no echo needed)
            const targetSocketId = userSockets.get(receiverId);
            if (targetSocketId) {
                io.to(targetSocketId).emit('receive_private_message', newMessage);
            }
        } catch (error) {
            console.error('Error saving private message:', error);
        }
    });

    // Message Reactions
    socket.on('message_reaction', async (payload) => {
        const { messageId, userId, emoji, receiverId } = payload;
        console.log('✨ Received reaction request:', { messageId, userId, emoji });

        try {
            const message = await Message.findOne({ id: messageId });
            console.log('🔍 Finding message in DB:', messageId, message ? 'Found' : 'NOT Found');
            if (message) {
                if (!message.reactions) message.reactions = [];

                // Toggle reaction: if user already reacted with the same emoji, remove it.
                // If they reacted with a different emoji, update it.
                const existingIndex = message.reactions.findIndex(r => r.userId === userId);

                if (existingIndex > -1) {
                    if (message.reactions[existingIndex].emoji === emoji) {
                        console.log('🔄 Toggling reaction OFF');
                        message.reactions.splice(existingIndex, 1);
                    } else {
                        console.log('🔄 Updating reaction emoji');
                        message.reactions[existingIndex].emoji = emoji;
                    }
                } else {
                    console.log('➕ Adding new reaction');
                    message.reactions.push({ userId, emoji });
                }

                await message.save();
                console.log('💾 Reaction saved successfully');

                // Broadcast updated reactions to both sender and receiver
                // (sender also needs it to sync if they have multiple tabs open)
                const targetSocketId = userSockets.get(receiverId);
                const senderSocketId = userSockets.get(userId);

                if (targetSocketId) {
                    io.to(targetSocketId).emit('update_message_reaction', { messageId, reactions: message.reactions });
                }
                if (senderSocketId && senderSocketId !== socket.id) {
                    io.to(senderSocketId).emit('update_message_reaction', { messageId, reactions: message.reactions });
                }
            }
        } catch (error) {
            console.error('Error handling message reaction:', error);
        }
    });

    // Delete Message (Soft Delete)
    socket.on('delete_message', async (payload) => {
        const { messageId, userId, receiverId } = payload;
        console.log('🗑️ Received delete request:', { messageId, userId });

        try {
            const message = await Message.findOne({ id: messageId });
            if (message && message.senderId === userId) {
                // Soft delete by clearing text, removing reactions, tracking state
                message.isDeleted = true;
                message.text = 'This message was deleted';
                message.reactions = []; 
                message.isEdited = false;
                await message.save();
                console.log('✅ Message marked as deleted successfully');

                const targetSocketId = userSockets.get(receiverId);
                const senderSocketId = userSockets.get(userId);

                if (targetSocketId) {
                    io.to(targetSocketId).emit('message_soft_deleted', { messageId, text: message.text });
                }
                if (senderSocketId && senderSocketId !== socket.id) {
                    io.to(senderSocketId).emit('message_soft_deleted', { messageId, text: message.text });
                }
            }
        } catch (error) {
            console.error('Error deleting message:', error);
        }
    });

    // Edit Message
    socket.on('edit_message', async (payload) => {
        const { messageId, userId, receiverId, newText } = payload;
        console.log('✏️ Received edit request:', { messageId, userId, newText });

        try {
            const message = await Message.findOne({ id: messageId });
            if (message && message.senderId === userId) {
                message.text = newText;
                message.isEdited = true;
                await message.save();
                console.log('✅ Message edited successfully');

                const targetSocketId = userSockets.get(receiverId);
                const senderSocketId = userSockets.get(userId);

                if (targetSocketId) {
                    io.to(targetSocketId).emit('message_edited', { messageId, text: newText, isEdited: true });
                }
                if (senderSocketId && senderSocketId !== socket.id) {
                    io.to(senderSocketId).emit('message_edited', { messageId, text: newText, isEdited: true });
                }
            }
        } catch (error) {
            console.error('Error editing message:', error);
        }
    });

    // Global broadcast (legacy component)
    socket.on('send_message', (data) => {
        socket.broadcast.emit('receive_message', data);
    });

    socket.on('disconnect', () => {
        let disconnectedUser = null;
        for (const [userId, socketId] of userSockets.entries()) {
            if (socketId === socket.id) {
                disconnectedUser = userId;
                userSockets.delete(userId);
                break;
            }
        }
        console.log(`Socket disconnected: ${socket.id} (User: ${disconnectedUser})`);
        io.emit('online_users', Array.from(userSockets.keys()));
    });
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
    console.log(`Socket.IO Server with REST API running on port ${PORT}`);
});
