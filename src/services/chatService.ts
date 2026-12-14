import { 
  collection, 
  query, 
  where, 
  addDoc, 
  arrayRemove,
  arrayUnion,
  serverTimestamp, 
  doc, 
  setDoc, 
  updateDoc,
  getDocs,
  getDocFromServer,
  limit,
  runTransaction,
  writeBatch
} from 'firebase/firestore';
import { deleteObject, ref, uploadBytesResumable } from 'firebase/storage';
import { db, storage } from '../lib/firebase';
import { Message } from '../types';

export const chatService = {
  // ... existing methods ...
  async getOrCreateChat(userA: string, userB: string): Promise<string> {
    const participants = [userA, userB].sort();
    const chatsRef = collection(db, 'chats');
    const q = query(
      chatsRef, 
      where('participants', '==', participants),
      where('type', '==', 'one-to-one'),
      limit(1)
    );
    
    const snapshot = await getDocs(q);
    if (!snapshot.empty) {
      return snapshot.docs[0].id;
    }

    // Create new chat
    const chatId = `direct_${participants.join('_')}`;
    const chatRef = doc(db, 'chats', chatId);

    return runTransaction(db, async (transaction) => {
      const existingChat = await transaction.get(chatRef);
      if (existingChat.exists()) return chatRef.id;

      transaction.set(chatRef, {
        chatId: chatRef.id,
        participants,
        type: 'one-to-one',
        unreadCount: {},
        createdAt: serverTimestamp(),
      });

      return chatRef.id;
    });
  },

  async createGroup(name: string, participants: string[]): Promise<string> {
    const newChatRef = doc(collection(db, 'chats'));
    await setDoc(newChatRef, {
      chatId: newChatRef.id,
      participants,
      admins: [participants[participants.length - 1]], // The creator is most likely the last added in current logic
      type: 'group',
      name,
      unreadCount: {},
      createdAt: serverTimestamp(),
      photoURL: `https://ui-avatars.com/api/?name=${encodeURIComponent(name)}&background=00a884&color=fff`,
    });

    return newChatRef.id;
  },

  async sendMessage(
    chatId: string, 
    senderId: string, 
    text: string, 
    type: 'text' | 'image' | 'video' | 'file' | 'system' = 'text', 
    mediaUrl?: string,
    replyTo?: string
  ) {
    const trimmedText = text.trim();
    if (!trimmedText || trimmedText.length > 10000) {
      throw new Error('Messages must contain between 1 and 10,000 characters.');
    }

    const messagesRef = collection(db, 'chats', chatId, 'messages');
    const messageRef = doc(messagesRef);
    const newMessage: Message = {
      messageId: messageRef.id,
      chatId,
      senderId,
      text: trimmedText,
      type,
      timestamp: serverTimestamp(),
      status: 'sent',
      ...(mediaUrl && { mediaUrl }),
      ...(replyTo && { replyTo })
    };

    const batch = writeBatch(db);
    batch.set(messageRef, newMessage);
    const chatRef = doc(db, 'chats', chatId);
    const lastMessageText = type === 'text' ? trimmedText : `[${type.charAt(0).toUpperCase() + type.slice(1)}]`;
    batch.update(chatRef, {
      lastMessage: {
        text: lastMessageText,
        senderId,
        timestamp: serverTimestamp(),
        status: 'sent'
      }
    });
    await batch.commit();

    return messageRef.id;
  },

  async editMessage(chatId: string, messageId: string, newText: string) {
    const trimmedText = newText.trim();
    if (!trimmedText || trimmedText.length > 10000) {
      throw new Error('Edited messages must contain between 1 and 10,000 characters.');
    }
    const messageRef = doc(db, 'chats', chatId, 'messages', messageId);
    await updateDoc(messageRef, {
      text: trimmedText,
      isEdited: true,
      updatedAt: serverTimestamp()
    });
  },

  async deleteMessage(chatId: string, messageId: string) {
    const messageRef = doc(db, 'chats', chatId, 'messages', messageId);
    await updateDoc(messageRef, {
      text: 'This message was deleted',
      isDeleted: true,
      type: 'text'
    });
  },

  async sendMediaMessage(
    chatId: string, 
    senderId: string, 
    file: File | Blob, 
    onProgress?: (progress: number) => void,
    audioDuration?: number
  ) {
    if (file.size > 50 * 1024 * 1024) {
      throw new Error('Attachments must be 50 MB or smaller.');
    }
    const isAudio = file instanceof Blob && file.type.startsWith('audio/');
    const type = isAudio ? 'audio' : file.type.startsWith('image/') ? 'image' : file.type.startsWith('video/') ? 'video' : 'file';
    const contentType = file.type.toLowerCase();
    const allowedTypes = new Set([
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
      'video/mp4',
      'video/webm',
      'video/quicktime',
      'audio/webm',
      'audio/ogg',
      'audio/mpeg',
      'audio/wav',
      'audio/mp4',
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ]);
    if (!allowedTypes.has(contentType)) {
      throw new Error('This attachment type is not supported.');
    }
    const fileName = file instanceof File ? file.name.slice(0, 255) : `audio_${Date.now()}.webm`;
    const storagePath = `chats/${chatId}/${senderId}/${crypto.randomUUID()}`;
    const storageRef = ref(storage, storagePath);
    
    const uploadTask = uploadBytesResumable(storageRef, file);

    return new Promise<void>((resolve, reject) => {
      uploadTask.on('state_changed', 
        (snapshot) => {
          const progress = (snapshot.bytesTransferred / snapshot.totalBytes) * 100;
          if (onProgress) onProgress(progress);
        }, 
        reject, 
        async () => {
          try {
            const messagesRef = collection(db, 'chats', chatId, 'messages');
            const messageRef = doc(messagesRef);
            const newMessage: Message = {
              messageId: messageRef.id,
              chatId,
              senderId,
              text: '',
              type,
              mediaUrl: storagePath,
              timestamp: serverTimestamp(),
              status: 'sent',
              metadata: {
                fileName,
                fileSize: file.size
              }
            };

            if (isAudio && audioDuration) {
              newMessage.audioDuration = audioDuration;
            }

            const batch = writeBatch(db);
            batch.set(messageRef, newMessage);
            batch.update(doc(db, 'chats', chatId), {
              lastMessage: {
                text: `[${type.charAt(0).toUpperCase() + type.slice(1)}]`,
                senderId,
                timestamp: serverTimestamp(),
                status: 'sent'
              }
            });
            await batch.commit();
            resolve();
          } catch (error) {
            try {
              await deleteObject(uploadTask.snapshot.ref);
            } catch (cleanupError) {
              console.error('Failed to remove an unreferenced chat upload:', cleanupError);
            }
            reject(error);
          }
        }
      );
    });
  },

  async resetUnreadCount(chatId: string, userId: string) {
    const chatRef = doc(db, 'chats', chatId);
    await updateDoc(chatRef, {
      [`unreadCount.${userId}`]: 0
    });
  },

  async setTyping(chatId: string, userId: string, isTyping: boolean) {
    const typingRef = doc(db, 'chats', chatId, 'typing', userId);
    await setDoc(typingRef, {
      isTyping,
      updatedAt: serverTimestamp(),
    }, { merge: true });
  },

  async markAsRead(chatId: string, messageId: string, isLastMessage: boolean) {
    const messageRef = doc(db, 'chats', chatId, 'messages', messageId);
    await updateDoc(messageRef, { status: 'read' });

    if (isLastMessage) {
      const chatRef = doc(db, 'chats', chatId);
      await updateDoc(chatRef, {
        'lastMessage.status': 'read'
      });
    }
  },

  async addReaction(chatId: string, messageId: string, userId: string, emoji: string) {
    const messageRef = doc(db, 'chats', chatId, 'messages', messageId);
    const messageDoc = await getDocFromServer(messageRef);
    const data = messageDoc.data();
    
    let reactions: any[] = data?.reactions || [];
    // Remove existing reaction from this user if it's the same emoji (toggle off) or different (update)
    const existingIndex = reactions.findIndex(r => r.userId === userId);
    
    if (existingIndex > -1) {
      if (reactions[existingIndex].emoji === emoji) {
        reactions.splice(existingIndex, 1);
      } else {
        reactions[existingIndex] = { emoji, userId, timestamp: new Date() };
      }
    } else {
      reactions.push({ emoji, userId, timestamp: new Date() });
    }
    
    await updateDoc(messageRef, { reactions });
  },

  async togglePinMessage(chatId: string, messageId: string, isPinned: boolean) {
    const messageRef = doc(db, 'chats', chatId, 'messages', messageId);
    const chatRef = doc(db, 'chats', chatId);
    const batch = writeBatch(db);
    batch.update(messageRef, { isPinned });
    batch.update(chatRef, {
      pinnedMessages: isPinned ? arrayUnion(messageId) : arrayRemove(messageId)
    });
    await batch.commit();
  },

  async createTaskFromMessage(userId: string, messageText: string): Promise<void> {
    const tasksRef = collection(db, 'users', userId, 'tasks');
    await addDoc(tasksRef, {
      title: messageText,
      status: 'pending',
      createdAt: serverTimestamp(),
    });
  }
};
