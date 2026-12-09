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

## License

MIT. See [LICENSE](LICENSE). Not affiliated with SYSJOINT; NanoVNA-F is their product.
