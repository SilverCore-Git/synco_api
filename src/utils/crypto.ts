
export const validateEncryptedPayload = (
    encryptedContent: string,
    encryptionIV: string
): boolean => {

    try {
        
        // check is a valid base64 string
        const contentBuffer = Buffer.from(encryptedContent, "base64");
        const ivBuffer = Buffer.from(encryptionIV, "base64");

        if (contentBuffer.length < 16 || ivBuffer.length < 12) {
            return false;
        }

        return true;
    }
    catch (error) {
        return false;
    }

};

export const generateRandomNonce = (length: number = 16): string => {
    const buffer = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
        buffer[i] = Math.floor(Math.random() * 256);
    }
    return buffer.toString("base64");
};

export const sanitizeInput = (input: string): string => {
    return input
        .trim()
        .replace(/[<>]/g, "")
        .slice(0, 1000);
};

export const validatePublicKey = (publicKey: string): boolean => {
    try {

        // Verify if it's a PEM formatted key
        if (publicKey.includes("-----BEGIN")) {
            return publicKey.includes("-----END");
        }

        // Verify if it's a valid base64 string
        Buffer.from(publicKey, "base64");
        return publicKey.length > 100;

    } catch {
        return false;
    }

};
