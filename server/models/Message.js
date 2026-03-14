import mongoose from 'mongoose';

const messageSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    senderId: { type: String, required: true },
    receiverId: { type: String, required: true },
    text: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
    replyTo: {
        id: { type: String, default: null },
        text: { type: String, default: null },
        senderName: { type: String, default: null }
    },
    reactions: [
        {
            userId: { type: String, required: true },
            emoji: { type: String, required: true }
        }
    ],
    isEdited: { type: Boolean, default: false },
    isDeleted: { type: Boolean, default: false }
});

const Message = mongoose.model('Message', messageSchema);
export default Message;
