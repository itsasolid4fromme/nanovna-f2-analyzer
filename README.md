# F2 Antenna Analyzer

A handheld-antenna-analyzer style app for the **NanoVNA-F V2**. It runs on the PC and drives the VNA over USB. The unit keeps its factory firmware; nothing is flashed.

## Start it

Double-click **Start Analyzer.bat**, or run `python app.py` on any OS. A console window starts a small local server and your browser opens `http://127.0.0.1:8817/`. Close the console window to quit.

- The VNA is found automatically (USB VID:PID 0483:5740). To pick one: `Start Analyzer.bat --port COM30`.
- No VNA handy? Press **Simulator** in the top bar, or run `Start Analyzer.bat --sim`.
- Only one program can own the VNA's port, so close NanoVNA-App or NanoVNA-Saver first.
- Needs Python 3.10+ and pyserial (`python -m pip install -r requirements.txt`).

## Tools

| Tab | What it does |
|---|---|
| **Antenna Check** | Sweeps a band preset (HF, VHF/UHF, LoRa/MeshCore, CB, marine, GMRS, ADS-B, GPS, Wi-Fi, or a custom range). Shows the SWR at your target frequency, the best SWR and where it is, the 2:1 bandwidth, band coverage, impedance and resonance. Gives a **shorten / lengthen hint**; enter the element length to get the cut in cm. If the dip is off the sweep, the sweep widens to find it. Charts: SWR, Smith, R and X, and return loss, with a data table, plus .s1p / .csv export and a copyable summary. |
| **Tune** | Sweeps continuously around the target and shows a big live SWR readout with a better/worse trend. Use it while adjusting an antenna or tuner. |
| **Cable Check** | Leave the far end open or shorted. Gives the length (enter a known length to get the real velocity factor), loss at common frequencies, and a TDR distance-to-fault trace. |
| **Multi-band** | Scans the ticked bands side by side. **Find resonances** lists every SWR dip in a wide range and names the band it falls in. |
| **Calibrate** | Guided OPEN / SHORT / LOAD for one band (fast, best), HF + 6 m, or everything up to 3 GHz. Calibrations are saved per VNA serial number and picked automatically: the finest one covering a sweep wins. Without one, the VNA's own calibration is used. |

## How it treats the VNA

- With an app calibration, the app turns the VNA's own calibration off (`cal off`) so it gets raw data. It turns it back on afterwards.
- `scan` changes the VNA's sweep range. About 4 s after the app's last sweep, the VNA gets back its original range and calibration state, and again on Disconnect and on exit.
- Some readings can't come from a passive antenna: no data (exact zeros), or a reflection above 1 when the VNA's calibration doesn't fit the sweep. The app drops or flags those readings instead of showing a fake perfect match.

## Files

- `app.py`: local web server and API; `vna.py`: USB serial driver and simulator; `rf.py`: calibration and analysis math; `web/`: the UI.
- `data/calibrations.json` is created the first time you save a calibration.
- Tests: `python -m unittest discover -s tests`. They run against the simulator, so no VNA is needed.

Project Material

Here is a good threaded solder on Type N Bulkhead you can use for your project: https://www.newark.com/fairview-microwave/sc9279/rf-coaxial-connector-n-coaxial/dp/89AK0776

Good Source for 6.35mm Coax: https://www.tek-stock.com/ut-250a-m17--m17-129-rg-401

Good Source for 3.58mm Coax: https://rfconnection.com/belden-9913f7-cable/coaxial-cable

Good Source for Fiberglass Tube https://mgs4u.com/product/34-od-12-id-18-wall-fiberglass-round-tube

The Bulkhead is 5/8-24 UNEF, I 3D printed both ends of my antennas

## License

MIT. See [LICENSE](LICENSE). Not affiliated with SYSJOINT; NanoVNA-F is their product.
<img width="1920" height="1080" alt="tune" src="https://github.com/user-attachments/assets/49d77597-c426-4b00-aa11-c4972921f226" />
<img width="1920" height="1080" alt="multiband" src="https://github.com/user-attachments/assets/f185b8f3-b620-4891-b161-9d8db34dfda4" />
<img width="1920" height="1080" alt="Calibrate" src="https://github.com/user-attachments/assets/23a164cb-3093-4e09-ba72-19aa8312caf9" />
<img width="1920" height="1080" alt="cablecheck" src="https://github.com/user-attachments/assets/a5a94e54-e0d3-4d24-a485-a3d3dd5c7a85" />
<img width="1920" height="1080" alt="antenna chcek" src="https://github.com/user-attachments/assets/369a97a5-8f66-4c53-969b-5142067dff1b" />
<img width="896" height="672" alt="IMG_3158" src="https://github.com/user-attachments/assets/85d3efaa-9c84-49a4-84ec-941c92353908" />
<img width="896" height="672" alt="IMG_3159" src="https://github.com/user-attachments/assets/e8639e55-4c65-45af-981a-b05921f7af28" />
