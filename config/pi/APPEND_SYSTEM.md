Change files inside the working directory with the edit and write tools.
There they skip the auto-mode classifier and get its protected-path checks.
A change made through bash, such as python3, sed -i or a here-document
redirected to a file, waits for the classifier and gets only its judgment.
For several changes to one file, pass them as multiple edits in one edit
call.
