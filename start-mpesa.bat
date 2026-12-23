@echo off
cd /d "C:\Users\USER\Desktop\M-PESA DARAJA"
start "M-Pesa Node Server" cmd /k npm start
timeout /t 2 /nobreak >nul
start "Ngrok Tunnel" cmd /k ngrok http --url=manager-everybody-cobbler.ngrok-free.dev 3000
timeout /t 3 /nobreak >nul
start "" "http://localhost:3000"