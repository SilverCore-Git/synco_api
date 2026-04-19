import fetch from 'node-fetch';

const SCORE_CDN_KEY = process.env.SCORE_CDN_KEY || '';

class SCoreCDN 
{

    constructor () {};

    private async CDNFetch (url: string, arg?: any)
    {

        const headers: Record<string, string> = {
            'x-api-key': SCORE_CDN_KEY,
            ...arg?.headers
        };

        if (!(arg?.body instanceof FormData)) 
        {
            headers['Content-Type'] = 'application/json';
        }

        return await fetch('https://cdn.silvercore.fr/api/v1' + url, {
            ...arg,
            method: arg?.method || 'GET',
            headers: headers
        });

    }


    public async upload({ file, collection }: { file: any, collection: string }) 
    {
        
        const formData = new FormData();
        
        const blob = new Blob([file.buffer], { type: file.mimetype });
        
        formData.append('file', blob, file.originalname);
        formData.append('collection', collection);

        try {
            
            const response = await this.CDNFetch('/upload', {
                method: 'POST',
                body: formData
            });

            if (!response.ok) 
            {
                const errorText = await response.text();
                throw new Error(`[SCoreCDN] Erreur upload : ${response.statusText} - ${errorText}`);
            }

            return await response.json();

        } 
        catch (error) 
        {
            console.error("[SCoreCDN] Erreur lors de l'envoi : ", error);
            throw error;
        }
        
    }

}



export default new SCoreCDN();