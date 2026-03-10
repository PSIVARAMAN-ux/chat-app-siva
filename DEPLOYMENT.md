# Render.com Deployment Guide

To deploy this Flask Chat App to **Render**, follow these simple steps using GitHub:

## 1. Push Code to GitHub
Render pulls your application directly from GitHub, so any time you push an update to your code, your website updates automatically.
1. Create a **New Repository** on GitHub.
2. Open your terminal in this project folder and run:
   ```bash
   git init
   git add .
   git commit -m "Initial commit"
   git branch -M main
   git remote add origin YOUR_GITHUB_URL
   git push -u origin main
   ```

## 2. Connect to Render
1. Create a free account at [Render.com](https://render.com).
2. Go to your Dashboard and click **New > Blueprint**.
   *(We have already included a `render.yaml` Blueprint file in this project, meaning Render will fully configure itself!)*
3. Connect your GitHub account and select your Chat App repository.
4. Click **Apply**.

## 3. Wait for Build
Render will now automatically:
- Download Python 3.10
- Install all dependencies (including `gunicorn`) from `requirements.txt`.
- Set up your `.env` variables and start a production server.

Once the console logs say `Build Successful`, click the URL at the top of your dashboard to view your live site!
