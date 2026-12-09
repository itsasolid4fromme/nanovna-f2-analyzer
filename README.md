# F2 Antenna Analyzer

A handheld-antenna-analyzer style app for NanoVNA-family VNAs. Plug the VNA into a computer, open the page, and check antennas and coax: SWR and the dip, a shorten/lengthen hint, live tuning, cable length/loss/TDR, multi-band scans and app-side calibration.

**Use it in your browser: https://vna.firststateit.io**. There's nothing to install. The page talks to the VNA over USB through the browser (Web Serial), and nothing you measure leaves your computer.

## Supported VNAs

Pick yours from the **VNA** list at the top of the page, or leave it on **Auto-detect**.

| VNA | Range used | Notes |
| --- | --- | --- |
| NanoVNA-F V2 | 50 kHz to 3 GHz | Tested on hardware. |
| NanoVNA-F V3 | 1 MHz to 6 GHz | |
| NanoVNA-F | 50 kHz to 1.5 GHz | |
| NanoVNA-H4 | 50 kHz to 1.5 GHz | Older firmware without `scan` output masks is handled. |
| NanoVNA-H | 50 kHz to 1.5 GHz | |
| NanoVNA (original) | 50 kHz to 900 MHz | |
| NanoVNA V2 / V2 Plus4 (S-A-A-2) | 50 kHz to 3 GHz (Plus4: 4.4 GHz) | Sends uncalibrated data over USB: calibrate in the app first. |
| LiteVNA 64 | 50 kHz to 6.3 GHz | Same as the V2. |

The NanoVNA, -H, -H4 and -F models speak the NanoVNA text shell (`ch>` prompt). The V2 family uses a binary register protocol. Auto-detect works out which one it is, then reads the model from the VNA's `info` reply. Only the NanoVNA-F V2 has been tried on real hardware so far. The other drivers follow [NanoVNA-Saver](https://github.com/NanoVNA-Saver/nanovna-saver)'s protocol code and are tested against emulated devices. If yours misbehaves, please open an issue with the model and firmware version.

## Browser requirements

- **Chrome or Edge** (or another Chromium browser) on Windows, macOS, Linux or ChromeOS. Firefox and Safari don't support Web Serial. They can still run the Simulator, or you can use the desktop version below.
- The first time, press **Connect** and choose the VNA in the browser's list. After that the page reconnects to it by itself.
- Only one program can use the VNA at a time, so close NanoVNA-Saver, NanoVNA-App or another tab first.
- Linux: your user needs access to the serial device (usually the `dialout` group).

## Tools

| Tab | What it does |
| --- | --- |
| **Antenna Check** | Sweeps a band preset (HF, VHF/UHF, LoRa/MeshCore, CB, marine, GMRS, ADS-B, GPS, Wi-Fi, or a custom range). Shows the SWR at your target frequency, the best SWR and where it is, the 2:1 bandwidth, band coverage, impedance and resonance. Gives a **shorten / lengthen hint**; enter the element length to get the cut in cm. If the dip is off the sweep, the sweep widens to find it. Charts: SWR, Smith, R and X, and return loss, with a data table, plus .s1p / .csv export and a copyable summary. |
| **Tune** | Sweeps continuously around the target and shows a big live SWR readout with a better/worse trend. Use it while adjusting an antenna or tuner. |
| **Cable Check** | Leave the far end open or shorted. Gives the length (enter a known length to get the real velocity factor), loss at common frequencies, and a TDR distance-to-fault trace. |
| **Multi-band** | Scans the ticked bands side by side. **Find resonances** lists every SWR dip in a wide range and names the band it falls in. |
| **Calibrate** | Guided OPEN / SHORT / LOAD for one band (fast, best), HF + 6 m, or the VNA's whole range. Calibrations are saved per VNA (by serial number where the VNA reports one, otherwise per model) and picked automatically: the finest one covering a sweep wins. Without one, the VNA's own calibration is used. **Export / Import** moves them between browsers or from the desktop version. |

## How it treats the VNA

- With an app calibration, the app turns the VNA's own calibration off (`cal off`) so it gets raw data. It turns it back on afterwards.
- A sweep changes the VNA's sweep range. About 4 s after the app's last sweep, the VNA gets back its original range and calibration state, and again on Disconnect. If you close the tab during that time, the browser asks first and the app restores the VNA meanwhile.
- Some readings can't come from a passive antenna: no data (exact zeros), or a reflection above 1 when the VNA's calibration doesn't fit the sweep. The app drops or flags those readings instead of showing a fake perfect match.
- In the website version, calibrations live in the browser's storage for the site. Clearing site data deletes them, so use **Export** now and then.

## Desktop version

`app.py` runs the same page from your PC with a small Python server that owns the serial port. It works in any browser, including Firefox, and keeps calibrations in `data/calibrations.json`. It drives the NanoVNA-F V2 (and other text-shell NanoVNAs with the same commands). The website version supports more models.

- Needs Python 3.10+ and pyserial: `python -m pip install -r requirements.txt`
- Run `python app.py` (Windows: double-click **Start Analyzer.bat**). Your browser opens `http://127.0.0.1:8817/`.
- Options: `--port COM30` picks the port, `--sim` uses the simulator.

## Host it yourself

The site is static files. `deploy/` serves `web/` with an unprivileged, read-only nginx container:

```sh
git clone https://github.com/itsasolid4fromme/nanovna-f2-analyzer.git
cd nanovna-f2-analyzer/deploy && docker compose up -d     # listens on :41470
```

Put an HTTPS reverse proxy in front of it, because browsers only allow Web Serial on HTTPS pages (and on `localhost`). Run `git pull` to update; no restart is needed.

## Files and tests

- `web/`: the page. `engine.js` is the in-browser engine: RF math, the Web Serial drivers, the simulator and the calibration store. `app.js` is the UI and `index.html` / `style.css` the layout.
- `app.py`, `vna.py`, `rf.py`: the desktop version's server, serial driver and math.
- `python -m unittest discover -s tests`: Python tests, run against the simulator.
- `node --test tests/engine.test.js`: JavaScript tests (Node 18+). They check `engine.js` against the Python math (`tests/golden.json`, rebuilt with `python tests/make_golden.py` after changing `rf.py`), and drive each driver through emulated NanoVNA, NanoVNA-H4, NanoVNA V2 and LiteVNA ports.

Project Material

Here is a good threaded solder on Type N Bulkhead you can use for your project: https://www.newark.com/fairview-microwave/sc9279/rf-coaxial-connector-n-coaxial/dp/89AK0776

Good Source for 6.35mm Coax: https://www.tek-stock.com/ut-250a-m17--m17-129-rg-401

Good Source for 3.58mm Coax: https://rfconnection.com/belden-9913f7-cable/coaxial-cable

Good Source for Fiberglass Tube https://mgs4u.com/product/34-od-12-id-18-wall-fiberglass-round-tube

The Bulkhead is 5/8-24 UNEF, I 3D printed both ends of my antennas

## License

MIT. See [LICENSE](LICENSE). Not affiliated with SYSJOINT, the NanoVNA projects or Zeenko. The product names belong to their owners.
<img width="1920" height="1080" alt="tune" src="https://github.com/user-attachments/assets/49d77597-c426-4b00-aa11-c4972921f226" />
<img width="1920" height="1080" alt="multiband" src="https://github.com/user-attachments/assets/f185b8f3-b620-4891-b161-9d8db34dfda4" />
<img width="1920" height="1080" alt="Calibrate" src="https://github.com/user-attachments/assets/23a164cb-3093-4e09-ba72-19aa8312caf9" />
<img width="1920" height="1080" alt="cablecheck" src="https://github.com/user-attachments/assets/a5a94e54-e0d3-4d24-a485-a3d3dd5c7a85" />
<img width="1920" height="1080" alt="antenna chcek" src="https://github.com/user-attachments/assets/369a97a5-8f66-4c53-969b-5142067dff1b" />
<img width="896" height="672" alt="IMG_3158" src="https://github.com/user-attachments/assets/85d3efaa-9c84-49a4-84ec-941c92353908" />
<img width="896" height="672" alt="IMG_3159" src="https://github.com/user-attachments/assets/e8639e55-4c65-45af-981a-b05921f7af28" />
