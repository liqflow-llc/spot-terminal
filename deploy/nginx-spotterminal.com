# /etc/nginx/sites-available/spotterminal.com
#
# Direct-origin nginx config (Let's Encrypt TLS, no Cloudflare proxy).
# Install:
#   sudo cp deploy/nginx-spotterminal.com /etc/nginx/sites-available/spotterminal.com
#   sudo ln -sf /etc/nginx/sites-available/spotterminal.com /etc/nginx/sites-enabled/spotterminal.com
#   sudo nginx -t && sudo systemctl reload nginx

server {
    listen 80;
    server_name spotterminal.com www.spotterminal.com;

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/acme;
    }

    location / {
        return 301 https://spotterminal.com$request_uri;
    }
}

server {
    listen 443 ssl;
    http2 on;
    server_name www.spotterminal.com;

    ssl_certificate /etc/letsencrypt/live/spotterminal.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/spotterminal.com/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    return 301 https://spotterminal.com$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name spotterminal.com;

    ssl_certificate /etc/letsencrypt/live/spotterminal.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/spotterminal.com/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header CF-Connecting-IP "";
        proxy_set_header CF-IPCountry "";
        proxy_set_header CF-Region-Code "";
        proxy_set_header CF-Visitor "";
        proxy_set_header CF-Ray "";
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
    }
}
