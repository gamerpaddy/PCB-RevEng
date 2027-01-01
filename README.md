# PCB RevEng - PCB Reverse-Engineering Workbench

### ▶ TRY IT OUT HERE: https://gamerpaddy.github.io/PCB-RevEng/

A zero-dependency open-source web app for reverse-engineering and repairing electronic PCBs from photos and exporting
a netlist you can import into EDAs like KiCad.

No building needed, no CDN, no server-side code. All local in your browser.

## Screenshots

<img width="1395" height="884" alt="firefox_Y0DzZSV5TD" src="https://github.com/user-attachments/assets/736af8c8-6c51-42c1-9f27-7dab81b1b7d5" /><img width="1395" height="881" alt="explorer_fNPKyWTlEj" src="https://github.com/user-attachments/assets/6d7c0738-7ff6-4e43-b938-0b9a53c8c6be" />





## Running
- **Github:** use the link above or the deployment page to access the latest iteration directly.
- **Locally:** Extract and just open `index.html` in any modern browser, no server needed.
- **On a web host:** just upload the folder to any static host (nginx, GitHub Pages, S3, …).

- **Chromium based browsers** cant use the OPFS feature if just the index.html was opened directly, due to a stupid config that doesnt allow OPFS on file:// urls. use a webserver (python etc.) for these kind of features.

Your session **autosaves to the browser** (IndexedDB, images included) - F5 or
closing the tab loses nothing; "New" clears it. Use Save/Open for files you
want to keep or move between machines.
Keep in mind that Browser plugins or settings that clear those storages will remove all progress if you didnt save it to a file.
Disabling javascript will stop this software from working completely.


## Workflow

1. **Load photos** deskew, align and calibrate the dimensions.
2. **Assign photos to layers** you can change the amount of layers in options
3. **Place parts** press C and click somewhere for a Quick menu, Hold shift while clicking for the Footprint selector.
4. **Assign values, types, prefixes** etc. make your life easier later by putting in the effort now.
5. **Create Nets** click on pins, edit parts in the inspector or draw wires, its up to you how you connect them.
6. **Edit Schematic** The schematic can be found under the Schematic tab or by pressing F2, arrange the blocks and connect them. In the KiCad export a net the wires connect completely needs no label, unless it goes on on another PCB page; a partially wired net gets one label per wired piece (on an open wire end first, else a wire corner) plus one on each pin no wire touches. Net labels you place yourself (N or right-click on a pin or a wire) are exported where you put them. Put a wired pin on another net and its wires come off; a wire that would still tie two different nets together is drawn red and left out of the export.
7. **Export** to your favourite EDA as long as it supports the file formats implemented, more to come.

<img width="1386" height="889" alt="explorer_jNP3z7rzYP" src="https://github.com/user-attachments/assets/7d973c74-52e4-4b1d-af42-f2bc29969553" />

## AI features ##
Yes.. no new software without AI nowadays. But its disabled by default and you dont need to use it, its not being forced on you!

Go to the experimental section to enable it and provide a API key. 

Currently it can support your in 3 tasks, finding pinouts, creating footprints, arranging parts in schematic. 
All highly unreliable and dependend on the weather, universe and what not.  verify results before use.
<img width="849" height="502" alt="firefox_c5I9GKGa1Z" src="https://github.com/user-attachments/assets/9dc9d180-fd45-4edf-9c00-2e131a050dd8" />
<img width="479" height="376" alt="firefox_CfrNjR6gwb" src="https://github.com/user-attachments/assets/b470025b-ece9-4e66-9901-5ac94488b9b6" />



## New features regularily.
Features change a lot, so i hold back editing this Readme feature list until i hit a equilibrium.

just try it out, you can undo anything and fiddle around in the sample project as much as you like.

**You got an great idea or found a bug? Open a Issue i will look into it.**


## Repair functionality ##
**If you are repairing and dont need the reverse engineering functionality, you are covered aswell.** 

Import allows you to open Boardview .brd and .cad files directly for troubleshooting and fault finding.


<img width="1126" height="771" alt="firefox_7J42z4hYx8" src="https://github.com/user-attachments/assets/df5ca5c1-3e36-4308-9b16-3523cea9397f" />
<img width="1906" height="1277" alt="firefox_oWt9LO7s4P" src="https://github.com/user-attachments/assets/ad96aaaf-efe0-439c-b3c6-83f26679bc34" />

<img width="1035" height="834" alt="grafik" src="https://github.com/user-attachments/assets/8480c82d-eeae-4b9e-81f7-ad24195cdcf8" />
<img width="470" height="535" alt="firefox_Rc7iDbgPLg" src="https://github.com/user-attachments/assets/de29b33b-b3fc-4f15-bdd1-21b3b38057b2" />


![Trace routing close-up](images/traces-closeup.jpg)

![Trace routing close-up](images/xray-closeup.png)

## License ##
I dont care about licenses really, do whatever you want but dont be an a-hole. 
