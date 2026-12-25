<?php
// DOGPANEL — Adminer limitado a las bases de este servidor y sin accesos sin contraseña.
function adminer_object()
{
    class DogpanelAdminer extends Adminer\Adminer
    {
        public function credentials()
        {
            return array('localhost', $_GET['username'], Adminer\get_password());
        }

        public function login($login, $password)
        {
            return $password !== '';
        }
    }
    return new DogpanelAdminer();
}

include __DIR__ . '/adminer.php';
