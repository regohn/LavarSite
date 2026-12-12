# PosDataRawUploadTool ("POS CSV Upload" page)

Copy of the Apps Script project 11dhvxgnCzJ72DGre_GEhzasQBveyT411rvPyTqp3yrn3kqpFt-9UpVAd.
Live page = that project's web app; changes here must be pushed with clasp to go live.

`upload.html` runs a client-side check before anything is sent: the CSV's first
column (DATE CREATED) must contain entries on the 1st day of the previous month
(Asia/Manila today). If not, nothing is uploaded and a big red alert + siren shows.
